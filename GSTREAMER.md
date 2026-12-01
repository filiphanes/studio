# PLAYOUT: implementation tasks for `gst` + `playout`

A universal playout and graphics server in the CasparCG mould, native to Studio Hub, with switchers modelled in it.

## 0. How to use this document (implementing agents: read first)

You implement **one task** from §3. To do it:

1. Read `AGENTS.md` fully. Its rules override convenience.
2. Read §1 (rules for every task) and §2 (the spec). **The spec is a contract.** Don't change it. If your task can't be done within it, stop and report exactly what blocks you.
3. Read the task's **Read first** files before writing code. Copy patterns from them; don't invent new ones.
4. Do only your task. Its **Don't** list is binding. If you notice other problems, list them in your report and leave them alone.
5. Run every **Acceptance** check. Report:
   - the files you changed;
   - each command you ran, with its output (shortened);
   - anything skipped or failing.

   Never report a check as passing if you did not run it.

Task sizes are S (under half a day), M (1–2 days) and L (3+ days). Tasks marked **[hard]** need GStreamer or GPU internals; assign them to a stronger agent or pair them with a review.

## 1. Rules for every task

- **Never use the user's hub or its data.** Test with a scratch hub the way `ext/ograf/test/ograf-workflow.test.mjs` does (`startHub`):
  - build `dist/studio-hub` (`go build -o dist/studio-hub ./core/studio-hub`);
  - run it with `STUDIO_ROOT=<repo>`, `STUDIO_HOME=<fs.mkdtemp dir>`, a free `PORT`, `NATS_PORT=-1`, `NATS_WS_PORT=-1` and `STUDIO_MDNS=0`;
  - talk to it with `BusClient` from `public/bus-client.js`.
  - Never touch ports 8080, 4222 or 4223, or the repo's `data/`, `nats/` or `files/`.
- **Language boundaries.**
  - JavaScript is plain ESM: Node 22 and browsers. No TypeScript, bundlers or npm dependencies.
  - Rust lives only in `ext/gst/engine/`. Go lives only in `core/`.
- **Official NATS clients only:** vendored nats.js through `public/bus-client.js` and the SDK `ctx`, and `async-nats` in Rust. Write no protocol code.
- **State model.**
  - A change of state is a KV parameter write.
  - A derived result is a read-only key.
  - A high-rate stream is a bus subject.
  - Something that happened is an event (`event.<origin>.<name>`, shape in `public/events.js`).
  - A relative or compound change is a command.
- **Manifest schemas** use only the subset in `public/schema-registry.js`: `type`, `enum`, `const`, `default`, `minimum`/`maximum`, length, `pattern`, `items`, `required`, `properties`, `additionalProperties`, `$defs`/`$ref`, `readOnly`, `persist`, `titleKey`/`descriptionKey`, `x-ui`. There is **no `oneOf`/`anyOf`**: give a union one object with a `type` enum, and check per-type fields in the backend handler (throw → the SDK restores the value and emits `event.<id>.error`).
- **i18n.**
  - Every visible string goes through `t()` and exists in both `locales/en.json` and `locales/sk.json`.
  - Declaration titles live at their manifest path: `panels.<id>`, `commands.<id>`, `contributes.rundown.cue.<id>`, `outputs.<id>`.
- **UI.**
  - Follow AGENTS.md "Visual language", "Live-state vocabulary" (red = on air, green = next, blue = selection) and the header control order.
  - Icons come only from `public/icons.js`.
  - Panels keep no module-level state.
  - Destructive controls use `hold: true`.
- **Project conventions.** No migrations, compatibility shims or auth. Don't commit unless the person running you asks.
- **Checks before you finish:**
  - `node --check` on every JS file you touched;
  - every JSON file you touched parses;
  - Go: `go vet ./... && go test ./...`;
  - Rust (in `ext/gst/engine`): `cargo fmt --check && cargo clippy -- -D warnings && cargo test`;
  - `npm test` stays green.
- **Spikes:** if a pass criterion fails, stop. Write down the findings and report; don't "fix" things by working around the spec.

## 2. Spec (the contract)

### 2.1 Decisions (fixed; do not revisit)

1. **Two extensions.**
   - `ext/gst`: a Rust engine, a generic declarative GStreamer host, supervised by the hub.
   - `ext/playout`: a Node backend, the playout server.

   There is **no switcher extension**: switchers are ways of operating playout layers (§2.6).
2. **`gst` is declarative.** Desired graphs and properties are KV keys, the engine reconciles running pipelines to them, and status is read-only keys. The only request is the WebRTC SDP handshake.
3. **Playout is a client of `gst`.** It derives `gst.graph.*` keys from its own keys.
4. **GStreamer ≥ 1.24 comes from package managers:** Homebrew, the official MSI or Chocolatey, apt. A bundled relocatable runtime is the fallback (phase 6).
5. **Rendering is GStreamer's GL mixer, `glvideomixer`, with `glshader` passes for the effects it lacks (A11).** It runs on the GPU through the platform's GL: Apple's OpenGL on Metal on macOS (GL 4.1), and GL on Linux and Windows. No software fallback is planned. The custom wgpu `layermixer` is no longer used in any graph; it stays as the comparison baseline (A11).
6. **Rust plugins are linked statically:** `gst-plugin-inter`, `gst-plugin-livesync`, `gst-plugin-fallbackswitch`; later `gst-plugin-webrtc` and `gst-plugin-ndi`.
7. **Platforms:** macOS (Apple Silicon), Windows x64, Linux x64/arm64.
8. **Browser sources:**
   - `wpesrc` on Linux, from apt;
   - `cefsrc` on macOS and Windows, built from gstcefsrc as a separate asset; on macOS the engine runs as `gst-host.app`.
   - Pages carry graphics only; clips play natively.
9. **First-wave I/O:** RTSP/SRT in and out, RTMP(S) out. **Multiview destinations:** a WHEP panel, a hub monitor (Displays opens `view.html`), NDI/SRT outputs.
10. **Goal:** a superset of CasparCG's playout and mixing, plus macOS, WebRTC, an RTSP server, reconnecting inputs, a T-bar, isolation and restart-safe KV state.

### 2.1a Owner decisions (amendments)

Recorded when the owner decided them. The evidence is in `ext/gst/README.md`. Each amendment overrides the text it names.

- **A1 (S3):** the per-cycle reading is the criterion (accepted). The memory-leak check is deferred to fine-tuning.
- **A2 (S4, no livesync):** livesync is not used now. Channel and route graphs carry no livesync (T21's channelGraph). A route aims for minimal latency. Measured without livesync: 2.0–2.2 frames per routed hop, steady, and the mixer still holds its last frame. The one-frame criterion of §3 S4 is replaced by the bound in A8.
- **A3 (networked inputs):** the operator sets the latency of a networked input (srt, rtsp, uri, whip) from its record's `latency` (ms). The latency does not grow automatically.
- **A4 (T17):** the `layermixer` choices in `ext/gst/README.md` are accepted as built: alpha key mode by default, the dip definition, crop as fractions, clockwise rotation, and the NV12 output flattened over the background.
- **A5 (★ menu):** a channel output keeps the channel's name as its title. The menu shows the output's page after the name, for example `Program · Renderer (transparent)`.
- **A6 (`gst.status.gpu`):** names the adapter that the `layermixer` element resolves (one selection function).
- **A7 (S1, hardware only):** S1 passes on hardware (Metal). The software-adapter criteria (the 1080p25 run with 4 layers on a software adapter, and the ±2/255 match with hardware) are waived for now by owner decision. The T17 software-parity test stays a skipped test; CI can enforce it with `LAYERMIXER_REQUIRE_SOFTWARE=1`.
- **A8 (S4, bound):** a routed hop passes at 2.5 frames (50 ms at 50 fps), judged by content age at the second mixer's output, on p95. The measured value without livesync is 2.0–2.2 frames, so S4 passes under this bound. The bound is accepted for now. Each route hop adds its own delay, so program routes stay at one hop.
- **A9 (T13, sampled tween points):** a generic tween (any element or pad, `glvideomixer` pads included) keeps its two control points, at `start` and `start + duration`, and adds samples of its easing between them: every 10 ms, and finer where the curve bends. Two points alone make cubic interpolation linear, so this is what makes the 41 easings work. Measured through GstController over a 500 ms tween, the error is at most 1.6e-3 for every easing, with at most 117 points. The owner chose this (option A). It amends the point rule in §3 T13 and "How the engine animates" in §2.3.
- **A10 (RTSP and SRT latency):** the default latency of an RTSP or SRT input is 200 ms (the record's `latency`; the graph builder applies it when the record has none). An RTSP input uses `rtspsrc` directly, with a `decodebin` on each of its streams (RTP carries no raw media), because `fallbacksrc` cannot set `rtspsrc`'s latency. An RTSP input therefore shows no fallback picture during a dropout. The engine's graph retry (2, 5, then 10 s) reconnects it. An SRT input keeps `fallbacksrc`, with the latency in its URI. `uri` and `whip` keep their current latency until they get a default.

- **A11 (mixer: `glvideomixer`, owner decision 2026-11-28):** the channel mixer is GStreamer's `glvideomixer`, with `glshader` passes for the effects it lacks. The custom `layermixer` element (wgpu, `ext/gst/engine/src/layermixer/`, built for S1 and T17) is no longer used in any graph, and no task extends it. The owner decided to keep it as the comparison baseline for performance and capabilities against `glvideomixer` (S1, step 5). Its measured results stay in `ext/gst/README.md`. The element already gives pad placement, alpha, crop, z-order, GL blend functions and controllable properties. The effects it lacks are GLSL, and Strom already has GLSL for many of them (`strom/backend/src/gst/shaders/glsl/`, commit b06d0a9, Apache-2.0 per GitHub). Each port keeps its source header and goes in `ext/gst/THIRD_PARTY.md`, under the rules in `STROM.md`. The owner approved these copies on 2026-11-28; whether the repo gets a LICENSE file is still open. What follows:
  - §2.4 is rewritten for `glvideomixer`. Where an older task says `layermixer` or wgpu, read `glvideomixer` and its `glshader` passes.
  - S1 runs again on `glvideomixer`. The software-adapter criteria and waiver of A7 no longer apply, so the S1 gate is open again. S3 and S4 measured with `compositor` and still stand; A8 stays for S4.
  - A4's behaviour (alpha key default, the dip, crop as fractions, clockwise rotation, NV12 flattened over the background) stays the contract for the mixer's output. A6 now names the GL renderer and version of the mixer's context, not an adapter.
  - No software fallback is planned. macOS runs the mixer on the GPU through Apple's OpenGL (GL 4.1 on Metal). Linux needs a GPU or Mesa; Windows needs a GPU driver.
  - The background colour `0xRRGGBBAA` is a solid-colour source at zorder 0, because `glvideomixer`'s own background is black, white, checker or transparent only.
  - Risk: Apple has deprecated OpenGL since macOS 10.14, and GL 4.1 is its last version. Recheck the mixer on each macOS release; a removal would need a new backend.
  - Measured on this Mac (Apple M5 Pro, GStreamer 1.28.9, GL 4.1 Metal), before S1 and not counted as its result: two live inputs (1920×1080 and 1280×720 at 50 fps) gave 100 frames in 2.28 s; eight live 1920×1080 inputs gave 500 frames in 10.27 s with 7.1 s of user CPU; eight unclocked 1920×1080 inputs of 500 frames each took 1.97 s, about 250 frames/s. The CPU figures include generating the test frames. Live wall time does not show dropped frames; S1 counts them.

### 2.2 Architecture

```
 panels · rundown cues · OGraf links · Companion · nats CLI
        │ KV playout.* / command.playout.*
        ▼
 ext/playout  (Node backend.js, SDK ctx) — derives ↓ only the keys that differ; reads gst.graph.*.status
        │ KV gst.graph.<g>, gst.graph.<g>.prop.*, gst.graph.<g>.transport   (all persist:false)
        ▼
 ext/gst  (Rust gst-host) — watches gst.graph.>, reconciles pipelines element by element
   in=<i>         input pipelines        ──▶ intersink "in=<i>=v|a"
   ly=<c>=<n>=<s> layer producer pipelines ─▶ intersink "ly=<c>=<n>=<s>=v|a"   (s = a | b)
   ch=<c>         channel: intersrc… ─▶ glvideomixer ─▶ intersink "ch=<c>=v|a"
   sub=<c>=<min>=<max>  range: intersrc of each layer ─▶ glvideomixer ─▶ intersink "sub=<c>=<min>=<max>=v"
   out=<c>=<o>    outputs: intersrc "ch=<c>…" (or "sub=…") ─▶ encoder ─▶ mux ─▶ sink   (or an RTSP mount)
   wr=<target>    WHEP encode ─▶ tee ─▶ webrtcbin per viewer
```

**Recovery:**

- **Engine restart:** it replays `gst.graph.>` and rebuilds everything by itself.
- **Playout crash or hot-reload:** the engine keeps running, so output never drops. Playout restarts, re-derives, and deletes stale keys it owns.
- **Hub restart:** playout re-derives the `gst` keys from its persisted keys.

### 2.3 `gst` interface

Every key is `persist:false`.

| Key | Shape | Written by |
| --- | --- | --- |
| `gst.graph.<g>` | GraphSpec | clients |
| `gst.graph.<g>.prop.<el>.<group>` | PropGroup on an element | clients (fast path: `kv.set`) |
| `gst.graph.<g>.prop.<el>.<pad>.<group>` | PropGroup on a pad | clients |
| `gst.graph.<g>.transport` | Transport | clients |
| `gst.graph.<g>.status` | GraphStatus | engine |
| `gst.status` | EngineStatus | engine |
| `gst.devices` | `Device[]` | engine (updated on hotplug) |

`<g>` is one key token, `[-_=a-zA-Z0-9]+`. Playout uses `playout=<kind>=<ids…>` with `=` as the separator, because ids never contain `=`.

**GraphSpec**

```json
{
  "owner": "playout",
  "state": "playing",
  "mount": "/main/pgm",
  "elements": {
    "src":  { "factory": "videotestsrc", "props": { "is-live": true, "pattern": "smpte" } },
    "conv": { "factory": "videoconvert" },
    "out":  { "factory": "intersink", "props": { "producer-name": "in=bars=v" } },
    "th":   { "factory": "appsink", "tap": { "subject": "playout.thumb.bars", "kind": "jpeg", "fps": 2, "width": 320 } },
    "win":  { "factory": "appsink", "display": { "mode": "fullscreen", "display": 0, "title": "Program" } },
    "lv":   { "factory": "level", "meter": { "subject": "playout.main.meter", "elements": ["lv"] } }
  },
  "links": [["src", "conv"], ["conv", "out"], ["dec.video", "q"], ["q", "mix.sink_%u"]]
}
```

- **`state`:** `playing`, `paused` or `null`.
- **`mount`:** optional. A graph with a mount is not run; it is served by the RTSP server at that path. Its elements must end in payloaders named `pay0`, `pay1`.
- **Element names:** `[a-z][a-z0-9_]*`.
- **Link endpoints:**
  - `name`: always pads;
  - `name.pad`: a named pad;
  - `name.tmpl_%u`: a request pad;
  - `name.video` / `name.audio`: the first sometimes-pad with that media type, linked when it appears.
- **`wipe`** (`glshader` only, ST06): `true` marks the engine's wipe pass. The engine sets the element's `fragment` from its own `mixer/wipe.glsl` and its identity `uniforms` at construction; a `wipe` prop group (`prop.<element>.wipe`) then carries the take's values. The field is not a GStreamer property.
- **`master-fx`** (`glshader` only, ST07): `true` marks the post-mix master FX pass. The engine sets its `fragment` from `mixer/master_fx.glsl` and its identity `uniforms`; an `fx` prop group (`prop.<element>.fx`) carries `{ master-fx, master-fx-progress, master-fx-start, master-fx-duration, master-fx-intensity }` (below). The field is not a GStreamer property.
- **`display`** (`appsink` only, T53): `{ mode: fullscreen|window, display, width?, height?, title? }` presents the frames in a native window on the hub machine (below); `gst.status.display.available` says whether the engine has a window server.
- **Props** are converted by the property's GParamSpec:
  - bool, ints and floats directly;
  - string;
  - enum by nick or number;
  - flags as `"a+b"`;
  - GstCaps and GstStructure from a string.

  Object-valued props are rejected and reported in the graph status.
- **`tap`** (appsink only) publishes JPEG bytes on `subject`, as a `Uint8Array`, i.e. `application/octet-stream`.
- **`meter`** publishes one byte frame at 25 Hz: for each listed `level` element, `[peakL, peakR, rmsL, rmsR]`, each byte = `clamp((dBFS + 60) / 60, 0, 1) × 255`.
- **`loudness`** = `{ subject, element?, interval }` (`stromdsp-meter` only) publishes the element's `stromdsp-meter` message as JSON on `subject` at the element's `interval`: `{ momentary, shortTerm, integrated, range, truePeak, samplePeak, rms, correlation, channels, time }`, camelCase with hub ms. Silence is −200, never NaN. The playout master meter sets it to `playout.<c>.loudness` (ST03).

**PropGroup**

```json
{ "values": { "x": 0.1, "opacity": 1, "blend": "screen" },
  "tween":  { "startedAt": 1764150000000.5, "duration": 500, "easing": "easeInOutSine", "from": { "x": 0 } } }
```

- Without `tween`, values apply now.
- With `tween`:
  - numeric values animate from their current value (or `from`) to `values`, starting at **hub time** `startedAt` (ms) and lasting `duration` ms;
  - non-numeric values apply at the start;
  - if the tween has already run out at replay, the final values apply.
- **How the engine animates:**
  - `glvideomixer` pads take GstController bindings on their controllable properties (§2.4, A9, A11);
  - other elements' numeric properties use GstController with interpolation, mode linear for `linear` and cubic otherwise.
- **Precedence:** when two groups set the same property, the one written later (higher KV revision) wins.
- **Deleting a group key** leaves the property at its last value.
- **A group that arrives before its element exists** is held and applied when the element appears.

**Transport** has the shape and meaning of `public/media-channel.js`: `{ paused, position, startedAt, speed, loop, start, end, duration? }`.

- The engine computes the target with Rust ports of `mediaElapsed`/`mediaLimit`.
- It seeks (accurate, flush) on any change of `paused`, `position`, `startedAt` or `speed`, and whenever the actual position drifts more than 0.25 s from the target (checked every 500 ms).
- At the limit it seeks to `start` when `loop` is set, otherwise it pauses on the last frame.

**Status records:**

- **GraphStatus** = `{ state: playing|paused|null|idle|error, error?: { message, element? }, since, latency?, position?, duration?, eos? }`. `since` is hub ms.
- **EngineStatus** = `{ version, gstreamer, gpu: { backend: metal|dx12|vulkan|gl, adapter, software }, browser: "wpe"|"cef"|null, display: { available }, elements: { <factory>: bool }, encoders: { video: [...], audio: [...] }, clock: { offset, rtt } }`.
- **Device** = `{ id, name, class, element, props, caps: [string] }`, from `GstDeviceMonitor`.

**Requests:** the Services Framework service `gst`.

- `gst.webrtc.offer` with `{ graph, video: "t", audio?: "ta", sdp }` replies `{ session, sdp }`. The engine adds a `webrtcbin` linked to the named tees of that graph, applies the offer, waits for ICE gathering (host candidates only, at most 2 s), replies with the answer, then forces a keyframe upstream.
- `gst.webrtc.close` with `{ session }` releases it.
- `gst.stinger.analyze` with `{ file }` replies with a `StingerClipInfo`: `{ width, height, framerateNum, framerateDen, frames, durationMs, hasAlpha, detectedLayout, coverPeakMs, coverPeak, matteStartMs, matteMidpointMs, matteEndMs, analysisMs }`. `file` is a path under `STUDIO_FILES_DIR`: no `..`, canonicalised below the folder; a missing file is 404 and a clip no decoder can read is 422, both standard service errors. The decode runs off the streaming path with a 60 s timeout and results are cached by path and mtime. `detectedLayout` is `classic`, `side_by_side`, `stacked` or `mask_only` (never `auto`).
- `gst.graph.launch` with `{ graph }` replies `{ launch }`, a read-only rendering of the graph as one `gst-launch-1.0` pipeline description. `graph` is a graph name (`gst.graph.<g>` is read from KV; a missing key is 404; the id is `[-_=a-zA-Z0-9]+`) or a `GraphSpec` object. Elements are emitted in name order (`GraphSpec.elements` is a map), links in spec order; each element gets its factory, name and every prop that differs from its `GParamSpec` default (construct-only included; enum nick, flags `a+b`, strings quoted and escaped, caps/structures as their quoted string form). Links keep their pad references (`name.`, `name.pad`, `name.tmpl_%u`); a `.video`/`.audio` endpoint becomes `name.video`/`name.audio` when the factory has a pad template of that name and `name.` otherwise (gst-launch cannot select a sometimes pad by media type). `state`, `mount`, taps, meters, displays and the transport are not rendered: gst-launch starts PLAYING, a mounted graph's element chain is exported without its RTSP mount, and those others are runtime layers or KV keys outside the spec. A malformed request or a spec the engine would reject is 400. The request writes nothing to KV, builds and runs no pipeline and imports nothing: a debug view, not state.

**Streams and events:**

- stream `gst.event`: JSON `{ graph, owner, type: error|warning|eos|state|stats, message?, element?, time }`;
- `event.gst.error` for engine-level failures only, such as a missing plugin.

**Engine behaviours:**

- **Hub clock.** Sample `hub.time` (it replies with a JSON number of ms): four samples 250 ms apart at start, then every 15 s, keeping the lowest RTT of the last 8. Offset = `hub + rtt/2 − localMonotonicAtReceive`, the same rule as `public/bus-client.js`. Map hub ms to pipeline running time through this offset and the shared base time.
- **Pipelines.** All use the system monotonic clock with one shared base time and `start-time = NONE`.
- **Owner idling.** If `ext.<owner>` exists with status `disabled` or `stopped`, that owner's graphs go to NULL with status `idle`. They come back when the status becomes `running`.
- **Config** (`STUDIO_EXTENSION.config`): `{ rtspPort: 8554, gpu: "auto" }`. `gpu` is `auto`, `software` or an adapter name.

### 2.4 Mixer: `glvideomixer` and `glshader` passes (A11)

The mixer is GStreamer's `glvideomixer` (the `opengl` plugin). The engine adds no mixer element; the wgpu `layermixer` stays registered only as the comparison baseline (A11). Where the element lacks an effect, a `glshader` pass supplies it: a GLSL fragment shader in front of a layer's pad or on the mixer's output. Where Strom already has the GLSL, the pass is ported from it, under the rules in `STROM.md`. This section is the contract for the channel mixer. The playout keys (§2.5) keep their names and units, and the engine maps them as follows.

- **Pads.** `sink_%u` request pads, one per layer side that carries a picture. They take the formats the element's bin accepts from system memory; S1 records the list. The bin does the upload and the YUV-to-RGB conversion.
- **Element properties.** `background` takes the bin's enum (`checker`, `black`, `white`, `transparent`). A background colour `0xRRGGBBAA` is a solid-colour source at zorder 0 instead. `force-live` and `latency` are inherited. `gst.status.gpu` reports the GL renderer and version of the mixer's context (A6, A11).
- **Pad properties** are the element's own. Positions and sizes are output pixels, so the engine converts the normalized values of §2.5 with the output size. Most are controllable (`alpha`, `crop-*`, `xpos`, the blend properties), so GstController can animate them.
- **Output.** The src pad carries system-memory video. A capsfilter after it sets size, rate and format (RGBA, or NV12 if S1 confirms it).

| Group | Mechanism |
| --- | --- |
| identity | `zorder` = layer. Each side is its own pad; `b` is the incoming side of a transition |
| transform `x`, `y`, `width`, `height` | `xpos`, `ypos`, `width`, `height` |
| transform `anchor-x`, `anchor-y` | folded into `xpos` and `ypos` by the engine |
| transform `rotation` | a `glshader` pass in the layer's space, clockwise (A4). `gltransformation` (`rotation-z`) is the alternative; S1 picks one |
| transform `perspective`, `corner-*` | a `glshader` pass that maps the four corners (a homography) |
| crop | `crop-left`, `crop-top`, `crop-right`, `crop-bottom` on the pad: integer source pixels; the engine converts the fractions of A4 |
| clip | no pad property: a `glshader` pass that discards the pixels outside the clip rectangle, in output space |
| look `opacity`, `visibility` | `alpha` = opacity × visibility (the engine multiplies them) |
| blend `normal`, `add` | normal: `blend-function-src-rgb` `src-alpha` and `blend-function-dst-rgb` `one-minus-src-alpha`, the element's defaults. add: `src-alpha` and `one`. Expected exact at any opacity; S1 checks |
| blend `multiply`, `screen` | multiply: `dst-color` and `one-minus-src-alpha`. screen: `src-alpha` and `one-minus-src-color`. Exact at full opacity only; below it the layer's colour is premultiplied in a `glshader` pass (S1 measures the error) |
| key `key-*` | a `glshader` pass with the luma, chroma and matte keys and the spec's similarity, smoothness, spill, clip, gain and invert. Strom's `look_chroma_key.glsl` and `stinger_matte.glsl` are the starting point. `glalpha` is not used: it does not expose these parameters |
| levels `brightness` … `out-max` | the same layer pass as crop and key. `glcolorbalance` covers only brightness, contrast, saturation and hue |
| tween | GstController on the pad's controllable properties (`alpha`, `xpos`, `crop-*`, and the others the element marks `controllable`), with sampled points (A9). Shader uniforms (wipe progress, key values) are not properties: the wipe shader animates itself from the buffer PTS and the engine sets its uniforms once per take (ST06) |

**Transitions** (on side `a`; `b` is the incoming side):

| `transition-style` | Mechanism |
| --- | --- |
| `cut` | `transition-position` 0 shows `a` only and 1 shows `b` only: an alpha switch, no fade |
| `mix` | `b`'s `alpha` goes from 0 to 1 with `transition-position` |
| `dip` | a solid `transition-color` pad under both sides, with the two alphas as in A4's dip definition |
| `wipe` | the incoming side's `glshader` writes the mask into its alpha: the back side's `wipe` group carries `u_pattern` (SMPTE 1–8, 21–24 and Strom's 101–116), edge, border and timing; the shader animates itself from the buffer PTS (`u_start`/`u_duration`). Both pads keep their own `alpha`. `transition-reverse` is `u_invert` (reversed progress) |
| `push`, `slide` | `xpos` and `ypos` of both sides: `slide` moves `b` over a still `a`; `push` moves both. `transition-reverse` swaps the direction |
| `sting` | a stinger clip on its own pad above the layer, keyed by its own alpha channel (T50) |

#### Prop groups from playout

The channel graph's `glvideomixer` pads take the prop groups that `ext/playout/server/layers.js` derives from the layer keys (T22), at `gst.graph.playout=ch=<c>.prop.mix.<pad>.<group>` (§2.3). A group is always complete: a missing key gives its defaults, so a pad never keeps a stale value. The value names are these, as `layers.js` and `graphs.js` emit them:

- `identity` `{ layer, side }`: `layer` is the pad's `zorder`. `side` (`a` or `b`) is a pairing tag, not an element property: `b` is the incoming side of a transition. The background is on pad `sink_0`, identity `{ layer: 0, side: a }`, because layer 0 is reserved for it (layers are ≥ 1).
- `transform` `{ x, y, width, height, anchor-x, anchor-y, rotation, crop-left, crop-top, crop-right, crop-bottom, perspective, corner-tl-x, corner-tl-y, corner-tr-x, corner-tr-y, corner-bl-x, corner-bl-y, corner-br-x, corner-br-y, clip-x, clip-y, clip-width, clip-height }`. The corner values are written only while `perspective` is on.
- `look` `{ opacity, blend }`; `visibility` `{ visibility }`; `levels` `{ brightness, contrast, saturation, gamma, in-min, in-max, out-min, out-max }`.
- `transition` `{ transition-style, transition-position, transition-color, wipe-pattern, wipe-softness, wipe-border, wipe-border-color, transition-reverse }`, on the pad with identity side `a` only. The `wipe-*` values and `transition-reverse` are written only for the styles `wipe`, `push` and `slide`.
- `wipe` `{ u_pattern, u_softness, u_border, u_border_color, u_start, u_duration, u_invert, u_position }`, on the shader element `wipe_<n>_<side>` of **both** sides (not a mixer pad): the picture side gets the identity and the incoming side the take's values, so a shader cannot keep a half mask after the sides swap. `u_start` is hub ms, `u_duration` ms, `u_border_color` `0xRRGGBBAA`; the engine turns them into the element's `uniforms` and latches the start to the branch's first buffer PTS.

The engine maps these to element properties as the table above says (`clip-*` has no pad property: its values feed the clip's `glshader` pass; the `wipe` values feed the wipe shader's `uniforms`). A pad's `alpha` is the product of its own factors, `opacity` × `visibility` and the side's share of a transition, and no other pad's values enter it; a `wipe` leaves both sides' shares at 1 and the shader masks `b`. From ST06 the styles `wipe`, `push` and `slide` and `transition-reverse` are applied. The engine still refuses the T34 items it has not built (the perspective and corner values, the clip, the levels, the keys, the blends other than `normal`, `add`, `multiply` and `screen`, and `sting`) and logs a warning for each while applying the rest of its group.

**The wipe pass (ST06).** Every layer side with a picture is `intersrc/color → queue → videoconvert (RGBA) → glupload → glshader ("wipe": true) → the mixer pad`, on both sides because the incoming side alternates with `front` (T24). `glupload` shares the mixer's GL context; without it the shader's GLMemory cannot link to the mixer. The graph marks the element and the engine supplies the fragment (`ext/gst/engine/src/mixer/wipe.glsl`), so the GLSL is not part of the KV graph. The uniforms are above; `time` comes from `glshader` (the buffer PTS in seconds) and the shader computes its own progress, so no per-frame KV or timer is involved. `p = 0` is `a`, `p = 1` is `b`. A border is a line at the mask's moving edge (`max(mask, band)` with the source alpha), never a second mask. The pattern table and the SMPTE mapping are in `ext/gst/README.md`.

**The master FX pass (ST07).** The channel graph is `glvideomixer → glshader ("master-fx": true) → gldownload → capsfilter (RGBA) → queue → intersink`. The `gldownload` is the boundary from the shader's GLMemory to the system-memory capsfilter and queue. The `fx` prop group's values are:

| Value | Type | Meaning |
| --- | --- | --- |
| `master-fx` | enum | `none`, `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative`, `ripple` |
| `master-fx-progress` | 0..1 | the manual progress when the run has no duration |
| `master-fx-start` | hub ms | the take's start; the engine latches the first buffer PTS and subtracts the elapsed time |
| `master-fx-duration` | ms | the run length; 0 is the manual fader |
| `master-fx-intensity` | 0..1 | the effect's depth (default 1) |

`none` is an exact identity pass. A timed group animates itself from the branch PTS with Strom's envelope (`4·p·(1−p)`, exactly 0 at both ends); a group without a duration uses `master-fx-progress`. Playout's `transition.style` may name any of the eleven effects: the pads run the effect's base transition (`delayed-cut`, an internal cut at p = 0.5, for the cut-family; `mix` for `flash`/`negative`/`ripple`; `push` for the whips) and derive.js writes the group from the layer machine's run/manual phase. The shader, its reference frames and the measurement are in `ext/gst/README.md`.

### 2.5 `playout` interface

**Units:**

- **Channel:** `channel.playout.<c>` = `{ name, order, width, height, frameRate, sampleRate, audioChannels: 2|8|16, background, tally: bool }`. It is managed with `ctx.channels`; deleting a channel purges `playout.<c>.>`.
- **Layer:** `playout.<c>.layer.<n>.*`, where `n` is an integer z-order (≥ 1). A layer exists while any of its keys exists.
- **Input:** `playout.input.<i>`, a shared live source opened once: a network stream, a capture device, an NDI or DeckLink source, a browser page (`kind: "page"`, `pageUrl`, and optional `width`/`height`/`frameRate`; the engine opens it through `wpesrc`/`cefsrc`, so an OGraf renderer output page is one), or a solid colour (`kind: "color"`, `color`; a live 16:9 `videotestsrc pattern=solid-color`). A page or colour input has no sound and publishes silence at `in=<i>=a`.
- **Output:** `playout.<c>.output.<o>`.
- **Reserved ids.** Channel ids `input` and `engine` are reserved through the SDK guard (T02). Input ids `master` and `live` are rejected by playout.

**Producer**: one object with `type` (no `oneOf`):

| type | Fields | Derived graph |
| --- | --- | --- |
| `color` | `color` (`#RRGGBB[AA]`) | `videotestsrc pattern=solid-color is-live=true` inside the channel graph |
| `media` | `file` (a path under `files/`) | its own pipeline: `uridecodebin3 uri=file://<STUDIO_FILES_DIR>/<file>` → `videoconvert` → intersink `ly=…=v`, audio likewise; driven by `gst.graph.<g>.transport` |
| `page` | `url`, `width`, `height`, `frameRate` | its own pipeline: Linux `wpesrc location=<abs url> draw-background=false`; macOS/Windows `cefsrc url=…` + `cefdemux`; caps `video/x-raw,format=BGRA,…` → intersink |
| `input` | `input` | none: the channel graph reads intersrc `in=<i>=v\|a` |
| `transport` | `live` (a KV key holding a transport record, e.g. `media.main.live`) | like `media`, with `file` and the transport taken from that record |
| `route` | `channel`, `layer?`, `background?`, `layers?: [min, max]` | none: the channel graph reads intersrc `ch=<c2>=v` (the whole channel, background included), `ly=<c2>=<n>=<front>=v` (one layer) or `sub=<c2>=<min>=<max>=v` (a range, T32) |

Any producer may carry `transition: { style, duration, easing, color?, wipe?, sting? }`. Besides `cut`, `mix`, `dip`, `wipe`, `push`, `slide` and `sting`, `style` may name a master FX (ST07): `glitch`, `flash`, `whipLeft`, `whipRight`, `punch`, `pixelate`, `zoomBlur`, `spin`, `roll`, `negative` or `ripple`. The pads run the effect's base transition and the channel's post-mix shader supplies the effect.

**Routes (T32).** A `route` reads another part of playout instead of opening a source of its own:

- `background: true`, or neither `layer` nor `layers`: `ch=<c2>=v`, the routed channel's composed output, its background included. A `layer` or `layers` beside `background` is ignored: one intersrc names one producer, and a channel's background cannot be read alone.
- `layer`: `ly=<c2>=<n>=<front>=v`, the routed layer's picture on the graph side that carries it (`front`; the layer machine knows it, and `a` is the default while it does not).
- `layers: [min, max]`: the sub-mix graph below, `sub=<c2>=<min>=<max>=v`. With `layer` as well, the two intersect (`[max(min, layer), min(max, layer)]`), exactly as the tally resolves them; an empty intersection shows nothing.

A route is video only: it adds no audio to the routing layer (use a media producer or a whole-channel route's channel audio for sound). A route that would make a graph read its own output is refused at the write with `event.playout.error` and `code: cycle`: its own channel output (`ch=<c>`), its own layer, a range that contains it, or any cycle through other routes. The graph builders refuse the direct cases too, and derive cuts a cycle that reaches the store another way, reports it and keeps the rest of the channel running. A layer route reads a layer producer graph, not the routed channel's mixer, so a route between layers of one channel is safe when it does not close a loop. A layer whose producer is `color` (it lives in its channel's mixer), `input` (it publishes `in=`, not `ly=`) or another `route` has no layer graph to read: route it as a whole channel or a range.

**Sub-mix.** `playout=sub=<c>=<min>=<max>` is a `glvideomixer` of the channel's layers in the range (each layer's front picture with its own transform, blend, levels and visibility) → capsfilter (the channel's size and rate, RGBA) → intersink `sub=<c>=<min>=<max>=v`. The background colour source is included only when `min ≤ 0`: layer 0 is the background, and `layers: [0, <bus>]` is the clean-feed convention (§2.6); above 0 the mix is transparent where no layer paints. It is video only. Derive writes it while a route range or an on output range names it, once per channel and range, and deletes it when neither does. An output with `layers` uses it as its video and keeps the channel's audio (`ch=<c>=a`, the full program mix), so a range never mixes the same audio twice.

**Tally.** The tally resolves routes recursively: a route's inputs are the routed channel's visible inputs (whole channel, one layer, or a range; both sides of a take count), and a cycle is cut and reported, never followed. Only `tally: true` channels feed `playout.input.<i>.tally`, so a PiP composition channel routed into the program channel puts its inputs on program of the program channel only.

**Stinger.** `playout.<c>.stinger` is the persisted preset of a compound take, not a transition style. The
`stinger` command reads it, analyzes the clip through the engine's `gst.stinger.analyze` service (ST08), plays
the clip on the reserved top layer **2000** (`STINGER_LAYER`; layers 2000 and above are its own) and changes
the program beneath it at the clip's cut point:

- `file` (required): a path under `STUDIO_FILES_DIR` (or a `/files/…` URL). Alpha is preserved: a codec without
  alpha is a classic or mask-only clip.
- `layout`: `auto` (default), `classic` or `matte`. `auto` reads the analysis: one picture is `classic`, a
  side-by-side or stacked track matte is `matte`. A mask-only clip has no graphic and is refused until T34's
  matte pass exists.
- `cutPoint`: integer ms into the clip. Without it, a classic clip cuts at `coverPeakMs` when the graphic covers
  at least half the frame, a matte clip at `matteMidpointMs`; the middle of the clip is the fallback.
- `mix`: the length of the take beneath the clip in ms; 0 (default) is a cut. It is clamped so it ends with the
  clip.
- `layer`: the program layer the take happens on, default 10 (the bus layer); it must be below 2000.
- `beneath`: the Producer the program cuts to, or null. A Producer is staged as the target's `next` when the
  command starts (so its graph preloads under the clip) and is taken at the cut point; null takes the target's
  `next` with its `play` at the cut point (the `next` the layer holds then). A null with no `next` at the
  command is a command error.

The clip's `live.startedAt` is its first frame on the hub clock; the take beneath is a transition (or a cut)
whose tween `startedAt` is `startedAt + cutPoint` and the layer is cleared at `startedAt + durationMs`. The
engine plays the tween exactly (a cut is applied on the next frame). The stinger layer is reserved: clients
cannot take layer 2000 or above. `stop`/`clear` on the stinger layer or the program layer, or a producer take
on either, cancels the pending cut and clears the clip; a new `stinger` command replaces the old one. The
completion is `event.playout.stinger` with `{ channel, state: played|cancelled|failed, file, cutPoint? }`; a
missing record, file or analysis is a command error and a `failed` event, and the program is never touched.

**Matte today.** The mixer has no per-pixel matte pass until T34 (`transition-style: sting`). A track-matte clip
therefore plays as the classic take it downgrades to in the engine's own planner: the graphic half (left of a
side-by-side clip, above a stacked one) is cropped out and scaled to the frame, and the program changes at the
matte midpoint. The matte half is not composited yet. That is the honest limit of T50 before T34.

**Keys.** "Fast" means written latest-wins with `kv.set`.

| Key | Shape | RO | Persist | Fast |
| --- | --- | --- | --- | --- |
| `…layer.<n>.producer` | Producer or null. **A write is a take**: a cut, or uses its `transition`. | | ✓ | |
| `…layer.<n>.next` | Producer + `auto?`: preloaded and running (clips paused on their first frame). `auto` takes it when the foreground ends. | | ✓ | |
| `…layer.<n>.transition` | `{ style, duration, easing, color?, wipe?, sting?, swap? }`: the default for `play`. `swap` moves the old foreground into `next`. | | ✓ | |
| `…layer.<n>.mix` | 0..1: a manual transition to `next`; reaching 1 completes the take | | ✗ | ✓ |
| `…layer.<n>.paused` / `position` / `loop` / `speed` / `in` / `out` | The clip transport, with the same meaning as `media.<ch>.*` | | ✓ | position |
| `…layer.<n>.on` / `fade` | boolean / `{ duration, easing }` | | ✓ | |
| `…layer.<n>.transform` | `{ x, y, width, height, anchorX, anchorY, rotation, perspective?: { tl:[x,y], tr, br, bl }, crop: { left, top, right, bottom }, clip?: { x, y, width, height }, opacity, tween?: { duration, easing } }`. Default: full frame, opacity 1. | | ✓ | ✓ |
| `…layer.<n>.blend` | blend mode (§2.4) | | ✓ | |
| `…layer.<n>.key` | `{ mode, color?, similarity?, smoothness?, spill?, clip?, gain?, invert? }` | | ✓ | |
| `…layer.<n>.levels` | `{ brightness, contrast, saturation, gamma, inMin, inMax, outMin, outMax, tween? }` | | ✓ | ✓ |
| `…layer.<n>.volume` | dB, −∞..+12 | | ✓ | ✓ |
| `…layer.<n>.gate` | Gate record (Audio) | | ✓ | |
| `…layer.<n>.comp` | Compressor record (Audio) | | ✓ | |
| `…layer.<n>.eq` | EQ record (Audio) | | ✓ | |
| `…layer.<n>.label` | string | | ✓ | |
| `…layer.<n>.live` | LayerLive (below) | ✓ | ✓ | |
| `…stinger` | `{ file, layout: auto\|classic\|matte, cutPoint?: ms, mix?: ms, layer?: integer, beneath?: Producer \| null }`: a compound-take preset; `stinger` plays it | | ✓ | |
| `playout.<c>.master` | dB | | ✓ | ✓ |
| `playout.<c>.masterProcessor` | Master processor record (Audio) | | ✓ | |
| `playout.<c>.live` | `{ layers: [n…], onAir: [input ids], next: [input ids] }` (routes resolved; written on takes only) | ✓ | ✓ | |
| `playout.<c>.output.<o>` | `{ name, kind: srt\|rtsp\|rtmp\|record\|ndi\|screen\|decklink, url?, mode?: caller\|listener\|rendezvous\|serve\|push, key?, latency?, passphrase?, pbkeylen?: 16\|24\|32, autoReconnect?, waitForConnection?, video: { bitrate, keyint }, audio: { bitrate }, layers?: [min, max], display?, fullscreen?, width?, height?, ndiName?, stream?: audio_video\|video\|audio, deviceNumber?, decklinkMode?, videoFormat?, connection?, audioChannels?: 2\|8\|16, keyer?: off\|internal\|external, genlock? }` | | ✓ | |
| `playout.<c>.output.<o>.on` | boolean (persisted, so a restart resumes the stream) | | ✓ | |
| `playout.<c>.output.<o>.status` | `{ state: idle\|starting\|live\|retry\|error\|unavailable, since, kbps?, error?, code?, device?, mode? }` | ✓ | ✗ | |
| `playout.input.<i>` | `{ name, order, kind: color\|srt\|rtsp\|uri\|device\|ndi\|whip\|decklink\|page\|media, always?, audio: { gain, delay }, color?, uri?, channel?, mode?: caller\|listener\|rendezvous, latency?, passphrase?, pbkeylen?: 16\|24\|32, autoReconnect?, waitForConnection?, streamid?, transport?, device?, ndiName?, url?, bandwidth?, stream?: audio_video\|video\|audio, deviceNumber?, decklinkMode?, videoFormat?, connection?, audioChannels?: 2\|8\|16 }` | | ✓ | |
| `playout.input.<i>.status` | `{ state: idle\|connecting\|live\|lost\|error\|unavailable, video?, audio?, since, error?, code?, device?, mode? }` | ✓ | ✗ | |
| `playout.input.<i>.tally` | `{ program: [channels], preview: [channels] }`, from `tally: true` channels only | ✓ | ✗ | |
| `playout.engine` | a mirror of `gst.status` + `ext.gst` status | ✓ | ✗ | |

(`…` means `playout.<c>`.)

**SRT options.** An `srt://` URL is validated when the record is written (scheme, host and port, known query keys, and a value for every key: a bare `key` without `=` is refused because GStreamer's SRT elements crash on it). The record's `mode`, `latency`, `passphrase`, `pbkeylen`, `autoReconnect` and `waitForConnection` win over the URL's. A calling sink is fed through a bounded leaky queue (`max(latency + 2 s, 3 s)`) so a stalled connection drops frames instead of growing memory; a listener never blocks the channel. An invalid option is refused at write time with `event.playout.error`, never a pipeline crash.

**NDI and DeckLink options (ST10/ST11).** These fields apply to their kind only; every other kind ignores them. `stream` is shared by both kinds and means `audio_video` (the default), `video` only or `audio` only. The names avoid the SRT `mode` and the capture-device `device`.

| Kind | Field | Maps to |
| --- | --- | --- |
| `ndi` input | `ndiName` or `url` | `ndisrc.ndi-name` or `ndisrc.url-address` (a sender's name, e.g. `HOST (Camera)`, or its address `127.0.0.1:5961`); one is required |
| `ndi` input | `bandwidth` | `ndisrc.bandwidth`, an integer −10..100 (100 highest, 10 audio only, −10 metadata only; default 100) |
| `ndi` input | `stream` | which `ndisrcdemux` pads reach `in=<i>=v`/`a`; the other branch is omitted |
| `ndi` output | `ndiName` | `ndisink.ndi-name`; required (the published stream name) |
| `ndi` output | `stream` | `audio_video`: `ndisinkcombiner` (video and F32LE interleaved audio) → `ndisink`; `video`/`audio`: the branch feeds `ndisink` directly |
| `decklink` input | `deviceNumber` | `decklinkvideosrc`/`decklinkaudiosrc.device-number` (0-based, default 0) |
| `decklink` input | `decklinkMode` | `mode`, a `GstDecklinkModes` nick (`auto`, `ntsc`, `pal`, `1080i50`, `1080p25`, `2160p5994`, …; default `auto`) |
| `decklink` input | `videoFormat` | `video-format` (`auto`, `8bit-yuv`, `10bit-yuv`, `8bit-argb`, `8bit-bgra`, `10bit-rgb`; default `auto`) |
| `decklink` input | `connection` | the video `connection` (`auto`, `sdi`, `hdmi`, `optical-sdi`, `component`, `composite`, `svideo`); audio uses `embedded` for SDI/HDMI/optical, `auto` otherwise |
| `decklink` input | `audioChannels` | `decklinkaudiosrc.channels` (2, 8 or 16; default 2) |
| `decklink` output | `deviceNumber`, `decklinkMode`, `videoFormat`, `connection`, `audioChannels` | the same fields on `decklinkvideosink`/`decklinkaudiosink`; `audioChannels` becomes the sink caps (2/8/16 at 48 kHz) |
| `decklink` output | `keyer` | `decklinkvideosink.keyer-mode` (`off`, `internal`, `external`; default `off`) |
| `decklink` output | `genlock` | accepted for compatibility; the stock sink has no genlock property, so the output is mode-matched to `decklinkMode` (a boolean) |

- **NDI input graph:** `ndisrc` (name/address, bandwidth, `timeout` 5000 ms, `connect-timeout` 10000 ms) → `ndisrcdemux`; its `video`/`audio` pads are converted into intersink `in=<i>=v|a`. There is no fallback picture (as with RTSP): `ndisrc` reports its own receive timeout and the engine rebuilds the graph after 2, 5, then 10 s, while the channel mixer holds the last frame. `url` is input-only (`ndisink` has no url-address); when an input names both, `ndiName` wins. **NDI output graph:** raw video (`videoconvert`) and audio (`audioconvert` → `audioresample` → capsfilter F32LE interleaved) into `ndisinkcombiner`, then `ndisink` (`ndi-name`, `async=false`); no H.264 encoder. `video` and `audio` skip the combiner.
- **DeckLink input graph:** `decklinkvideosrc` is always created, also for `audio` only, where its output is drained to a `fakesink`: the plugin refuses `decklinkaudiosrc` without a video source on the same device. `stream: video` has no audio source at all. **DeckLink output graph:** raw video through `videoconvert` → capsfilter (the mode's format, frame rate and interlace) → `decklinkvideosink` (`mode`, `video-format`, `keyer-mode`), audio through `audioconvert` → `audioresample` → capsfilter (S16LE, 48 kHz, `audioChannels`) → `decklinkaudiosink` (`async=false`); no H.264 encoder. `audio` only feeds the videosink live black 1920×1080 UYVY 25p and runs it in `1080p25`/`8bit-yuv` so the pipeline reaches PLAYING. `connection` is a source property; the sink has no connector setting and ignores it. A keyer takes its alpha from the pixel format, so a fill+key output sets `videoFormat` to `8bit-bgra` or `8bit-argb`. Nothing interlaces, deinterlaces or scales: a picture whose size or interlace does not match an explicit `decklinkMode` fails negotiation and is reported, never converted silently.
- **Media input graph:** a `media` input names a media channel (`channel`) and follows `media.<channel>.live`: `uridecodebin3` on the record's file → `in=<i>=v|a`, and the live record becomes `gst.graph.playout=in=<i>.transport` (`file`, `paused` with `blank` folded in, `position`, `startedAt`, `speed`, `loop`, `start`/`end`, `duration`). The engine's transport rule gives the input the channel's playhead; at EOS it loops while the channel loops, otherwise it pauses on the last frame. A **still image** has no transport: `imagefreeze` turns its one decoded frame into a live stream, so a viewer that connects after the decode (the Multiview's input cell, a WHEP page) still sees it; a blanked still is a black frame. An **audio file** (MP3) decodes into `in=<i>=a` and publishes a black picture on `in=<i>=v`, with the transport driving its playhead. A silent clip or still publishes silence at `in=<i>=a` (a layer always looks for its audio branch). With no file (a blank channel or no live record) the input builds no graph and stays `idle`.
- **Unavailable runtime.** If `gst.status.elements` does not report the factories a record needs (`ndisrc`/`ndisrcdemux`, or `ndisink`/`ndisinkcombiner`; `decklinkvideosrc`/`decklinkvideosink` and the audio elements when used), graph building throws GraphError `unavailable`, the record's status becomes `unavailable` with `code: "ndi-runtime"` or `"decklink-runtime"`, and `event.playout.error` carries the same code with the missing factory and the install to make. A DeckLink record is also `unavailable` when `gst.devices` has entries but no DeckLink card matches `deviceNumber` (an empty list means the monitor has not reported yet). No graph is written and the rest of the channel keeps running. A present plugin whose runtime cannot load (NDI's `Failed loading NDI SDK`) or whose source/card disappears later is the element's own error: the engine retries the graph (2, 5, then 10 s) and the status carries `retry`, the error and, for DeckLink, the device and mode.
- Both records are validated at write time (`server/interface.js` calls `inputRecordProblem`/`outputRecordProblem`): a missing NDI name/address, a bandwidth outside −10..100, an unknown `stream`, mode, format, connection, channel count, keyer or a negative device number, or a `media` input without a media channel id, is refused with `event.playout.error` (`code: "invalid"`), never only at graph build.

**LayerLive** = `{ producer, next, visible, inputs: [ids], transition: { style, startedAt, duration, easing } | { manual: true } | null, fade: { from, to, startedAt, duration, easing } | null, tweens: { transform?, levels? }, ...transport }`.

- `tweens` entries are `{ from, to, startedAt, duration, easing }`.
- The transport fields follow the `public/media-channel.js` contract (`file`, `paused`, `position`, `startedAt`, `start`, `end`, `loop`, `speed`, `duration`) when the producer is `media` or `transport`.
- Every `startedAt` is hub ms. Clients interpolate; nothing is written per frame.

**Audio.** Values are dB unless a unit says otherwise. JSON has no −∞, so the floor of every dB value in this section is **−200**: at or below it is silence (linear 0). `…layer.<n>.volume` (dB, −∞..+12) and `playout.<c>.master` (dB) keep their meaning and are written with the same floor. Each record below is one persisted KV key; a write replaces the whole record.

- **Layer strip.** Each layer side with audio (`a` and `b`, the crossfade sides of T28) runs gate → compressor → EQ → its `volume`. A neutral record changes no sound, whether or not `enabled` is set.
  - `playout.<c>.layer.<n>.gate` = `{ enabled, mode, openThreshold, closeThreshold, attack, hold, release, reduction, ratio }`. `mode` is `gate` or `expander`. `openThreshold`, `closeThreshold` and `reduction` are dB in −120..0; keep `closeThreshold` at or below `openThreshold`; `reduction` is the attenuation while closed, and 0 dB is none. `attack` is 0..500 ms, `hold` and `release` 0..5000 ms. `ratio` is 1..20 and applies in `expander` mode only. Default: `{ enabled: false, mode: "gate", openThreshold: -40, closeThreshold: -50, attack: 5, hold: 50, release: 150, reduction: 0, ratio: 1 }`.
  - `playout.<c>.layer.<n>.comp` = `{ enabled, threshold, ratio, attack, release, makeupGain, knee }`. `threshold` is −60..0 dB and `makeupGain` 0..24 dB; both are stored in dB, and the graph builder sets the element's linear value, `10^(dB/20)`. `ratio` is 1..20, `attack` 0..500 ms, `release` 0..5000 ms, `knee` 0..12 dB. Default: `{ enabled: false, threshold: 0, ratio: 1, attack: 10, release: 100, makeupGain: 0, knee: 0 }`.
  - `playout.<c>.layer.<n>.eq` = `{ enabled, bands }`. `bands` is exactly four in v1, and the element's `num-bands` is 4 at build time and never changes. A band is `{ enabled, type, frequency, gain, q }`: `type` is `off`, `lowPass`, `highPass`, `bandPass`, `bandPassPeak`, `notch`, `allPass`, `peaking`, `lowShelf` or `highShelf`; `frequency` is 20..20000 Hz, `gain` −24..24 dB, `q` 0.1..10. Default: flat and disabled, with four bands `{ enabled: false, type: "off", gain: 0, q: 1 }` at 100, 500, 2000 and 8000 Hz.
- **Master processor.** `playout.<c>.masterProcessor` = `{ enabled, preset, inputGain }`. `preset` is `ebu-r128`, `atsc-a85`, `streaming` or `speech`; `inputGain` is −24..24 dB. The graph builder fixes the element's `latency-mode` at `standard` and `num-bands` at 4; neither is exposed. Default: `{ enabled: false, preset: "ebu-r128", inputGain: 0 }`.
- **Element properties.** `ext/playout/audio.js` maps the records to element properties, and the graph builder uses it. The compressor's `threshold` and `makeup-gain` become linear values; the other values keep their units; a disabled EQ band is `type: off`.
- **Loudness** is a bus stream, not KV: `playout.<c>.loudness` carries JSON at 2 Hz, measured at the master tap below. Fields: `momentary`, `shortTerm`, `integrated`, `range` (LU), `truePeak`, `samplePeak`, `rms` (one dB value per channel), `correlation` (−1..1), `channels` and `time` (hub ms). Silence reads −200, never NaN.
- **Tap points.**
  - Layer meter: one `level` per layer, post-fader and pre-mix. The layer's two sides are summed by a per-layer `audiomixer` after their strips and faders; that sum feeds the `level`, which feeds the channel `audiomixer`. One element per layer keeps the frame length.
  - Master meter: the chain is `volume` (`master`) → `stromdsp-broadcastprocessor` → `stromdsp-meter` (the loudness source) → `level` → output tee; the master meter reads after the processor and before the output. It replaces the `level` after the channel mixer in T21.
  - `playout.<c>.meter` keeps its format: one frame at 25 Hz of four bytes per element (`peakL`, `peakR`, `rmsL`, `rmsR`), in layer order with the master last. Each byte is `round(clamp((dBFS + 60) / 60, 0, 1) × 255)`, the §2.3 formula rounded to the nearest integer. A byte of 0 is at or below −60 dBFS, so −∞ reads as 0.

**Commands** use `$defs.layerArg` = `{ channel?: string, layer: integer }`, defaulting to the first channel by `order`.

| Command | Default key | Effect |
| --- | --- | --- |
| `play` | `a` (panel scope) | Takes `next` with `.transition` (or an argument `transition`). |
| `cut` | `c` (panel scope) | Same as `play`, with style `cut`. |
| `stop` | — | Producer → null with the transition. |
| `pause` | — | Toggles `paused`. |
| `clear` | — | `{ channel?, layer? }`; held in UIs. |
| `grid` | — | `{ channel, layout, cells: [Producer\|null], overlay?: bool }`: writes layers 1…n as cells (a null cell clears its layer), plus an overlay page on layer 17. |
| `stinger` | — | `{ channel? }`: plays `…stinger` on the channel (the first by `order` when absent); a compound take, not a transition style. |
| `stopOutputs` | — | Idempotent; held in UIs. |

**Endpoints** (`bus.serve`):

- `playout.schema` for `x-ui.remote`: input ids, channel and layer ids, devices (from `gst.devices`) and producer fields per type.

**Events and streams:**

- `event.playout.error`, `.input` (lost/back), `.output` (connected/retrying/failed), `.ended` (a clip ended on a layer), `.stinger` (played/cancelled/failed, with the file and cut point)
- stream `playout.<c>.meter`
- stream `playout.<c>.loudness` (JSON, 2 Hz; see Audio)
- stream `playout.stats` (JSON, 1 Hz)

**HTTP** `"http": ["/playout/whep"]`, through the hub bridge (`core/hub/httpserver.go:170-318`; the request JSON is `{ method, path, query, headers, body | bodyBase64 }` and the reply is `{ status, headers, body }`):

- POST `/playout/whep/<target>` with an SDP offer, where `<target>` is `<c>`, `<c>/<n>`, `<c>/<n>/next` or `input/<i>`.
  - Playout ensures the graph `playout=wr=<target>`: intersrc → `videoconvert` → H.264 encoder (low latency, keyframe every 1 s) → `h264parse` → `rtph264pay config-interval=-1` → `tee name=t allow-not-linked=true`, plus Opus → `rtpopuspay` → `tee name=ta`.
  - It calls `gst.webrtc.offer` and replies 201 with `content-type: application/sdp`, `location: /playout/whep/session/<id>` and the answer.
- DELETE `/playout/whep/session/<id>` → `gst.webrtc.close` → 200.
- A `wr` graph is removed 10 s after its last session closes.

**Pages:**

- `view.html?channel={channel}` (manifest output `"channel": true`): a WHEP player.
- `overlay.html?channel=<c>`: the multiview overlay, with labels from layer `label`s, tally borders from `playout.input.*.tally`, meters and the hub clock.

**Contributions** (`contributes."rundown.cue"`; `match` uses `*`):

- `play`: `playout.{channel}.layer.10.producer`
- `next`: `…layer.10.next`
- `take`: `$command.playout.play`
- `layerOn`: `…layer.10.on`
- `move`: `…layer.10.transform`
- `output`: `playout.{channel}.output.<o>.on`

**Panels:** `layers`, `switcher`, `multiview`, `inputs`, `outputs`, `audio` (described in their tasks).

### 2.6 Switchers in playout (no extra state)

| Switcher concept | Playout |
| --- | --- |
| M/E bus | Any layer, usually 10 on a `tally: true` channel, with `transition.swap: true` |
| Program / preview | The bus layer's `producer` / `next` |
| CUT / AUTO | `command.playout.cut` / `command.playout.play` with `{ channel, layer }` |
| T-bar | `…layer.<bus>.mix` |
| Keys / DSK | Layers above the bus: `on` + `fade` |
| Fade to black | A top layer, `{ type: "color", color: "#000000" }` with `on` |
| Picture-in-picture or scene as a source | An auxiliary channel → a `route` producer |
| Audio-follow-video | Layer audio follows its mix |
| Tally | `playout.input.<i>.tally` |
| Multiview | A channel built by `grid`: route layers + the overlay |
| Clean feed | An output with `layers: [0, <bus>]` |

### 2.7 Developer setup (installed by T04)

| OS | Install |
| --- | --- |
| macOS | `brew install gstreamer rustup` and `rustup-init` (Apple Silicon) |
| Linux (Debian/Ubuntu) | `apt install libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev libgstreamer-plugins-bad1.0-dev libgstrtspserver-1.0-dev gstreamer1.0-plugins-{base,good,bad,ugly} gstreamer1.0-libav gstreamer1.0-nice gstreamer1.0-wpe mesa-vulkan-drivers`, plus rustup |
| Windows | GStreamer MSVC runtime + devel MSI; `PKG_CONFIG_PATH=%GSTREAMER_1_0_ROOT_MSVC_X86_64%lib\pkgconfig`; rustup (MSVC toolchain) |

The engine binary is installed to `ext/gst/bin/<goos>-<goarch>/gst-host[.exe]`, where `<goos>` is `darwin`, `linux` or `windows` and `<goarch>` is `arm64` or `amd64`.

## 3. Tasks

### Overview and order

| ID | Title | Depends on | Size | Skills |
| --- | --- | --- | --- | --- |
| T00 | Publish this document as `PLAYOUT.md` | – | S | docs |
| T01 | Core: manifest `"enabled": false` | – | S | Go |
| T02 | SDK: reserved channel ids | – | S | JS |
| T03 | OGraf: transparent renderer output | – | S | JS/HTML |
| T04 | Engine skeleton + `ext/gst` extension | T01 | M | Rust |
| T05 | Easing + transport vectors (JS) | – | S | JS |
| S1 | Spike: `glvideomixer` feasibility **[hard]** | T04 | M | Rust/GStreamer GL |
| S2 | Spike: browser sources | T04 | M | GStreamer |
| S3 | Spike: live element add/remove **[hard]** | T04 | M | GStreamer |
| S4 | Spike: inter + livesync isolation | T04 | S | GStreamer |
| S5 | Spike: A/B preload + manual mix | T04 | S | GStreamer |
| S6 | Spike: WHEP through the hub mount | T04 | M | GStreamer/JS |
| — | **Gate: S1, S3, S4 must pass before M2** (S3 and S4 passed by amendments A1 and A8; S1 passes again on `glvideomixer`, A11) | | | |
| T10 | Engine: KV watch, hub clock, status/devices | T04 | M | Rust |
| T11 | Engine: build graphs from GraphSpec | T10 | M | Rust |
| T12 | Engine: element-level reconciler **[hard]** | T11, S3 | L | Rust |
| T13 | Engine: prop groups + tweens | T12, T05 | M | Rust |
| T14 | Engine: transport following | T12, T05 | M | Rust |
| T15 | Engine: taps, meters, telemetry | T11 | S | Rust |
| T16 | Engine: RTSP mounts | T11 | S | Rust |
| T17 | Engine: `glvideomixer` graph and layer passes v1 **[hard]** | S1, T05 | L | Rust/GStreamer GL |
| T18 | Engine integration test | T13–T17 | S | JS |
| T20 | Playout: manifest, locales, backend wiring | T02, T04 | M | JS |
| T21 | Playout: `graphs.js` (pure) | T20 | M | JS |
| T22 | Playout: `layers.js` + `transport.js` (pure) | T20, T05 | S | JS |
| T23 | Playout: `derive.js` | T21, T22 | M | JS |
| T24 | Playout: layer state machine + commands | T23 | L | JS |
| T25 | Playout: inputs | T23 | S | JS |
| T26 | Playout: outputs SRT/RTSP/RTMP | T23 | M | JS |
| T27 | Playout: tally + channel live | T24 | S | JS |
| T28 | Playout: audio basics + meters | T24 | S | JS |
| T29 | Playout: cue contributions | T24 | S | JS |
| T2A | Playout workflow test | T24–T28, T18 | M | JS |
| T2B | Panels: `inputs`, `outputs` | T25, T26 | M | JS/UI |
| T2C | Panel: `layers` (no preview) | T24 | M | JS/UI |
| T2D | Panel: `switcher` | T24, T27 | M | JS/UI |
| T2E | Docs: README, AGENTS, playout README | T2A | S | docs |
| S7 | Measure: the KV hop for fast properties | T2A | S | JS |
| T30 | WHEP end to end + `view.html` | T2A, S6 | M | Rust/JS |
| T31 | Previews + direct manipulation | T30, T2C, T2D | M | JS/UI |
| T32 | `route` producers + compositions | T2A | M | JS |
| T33 | `grid`, overlay, `multiview` panel | T30, T32, T27 | M | JS/UI |
| T34 | Mixer v2: transitions, keys, full blend set **[hard]** | T17 | L | Rust/GLSL |
| T40–T44 | NDI, WHIP, record, audio panel, output stats | M3 | — | expand before assigning |
| T50–T57 | Stingers, zero-copy, DeckLink, screen, shared encodes/4K, CEF isolation, CI/release, install/bundled runtime | M4 | — | expand before assigning |
| T60 | Optional: AMCP compatibility | M4 | — | expand before assigning |

Milestones: M0 = T00–T05 + spikes; M1 = T10–T18; M2 = T20–T2E + S7; M3 = T30–T34; M4 = T40–T44; M5 = T50–T57; M6 = T60.

### M0: foundations

#### T00: Publish this document

- **Do:** copy this document unchanged to `PLAYOUT.md` at the repo root, next to `RESOLUME.md`.
- **Acceptance:** `PLAYOUT.md` is identical to this text.
- **Don't:** start any other task.

#### T01: Core: manifest `"enabled": false` default

- **Why:** `gst` and `playout` must stay off on machines without GStreamer until an operator enables them.
- **Read first:** `core/hub/ext.go` (`enabledValue` at line 228, `configEnabled`, `onConfigChange`), `core/hub/manifest.go`, `core/hub/manifest_test.go`, `core/hub/ext_test.go`, the `README.md` manifest table.
- **Do:**
  1. Read an optional top-level boolean `enabled` from `manifest.json`; an absent key means `true`.
  2. In `enabledValue`, when `cfg == nil` (no `config.ext.<id>` key), return the manifest default instead of `true`. The shell extension stays always enabled.
  3. Let `declarationIssues` warn when `enabled` is not a boolean.
  4. Add tests:
     - a manifest with `"enabled": false` and no config key gives status `disabled`;
     - writing `config.ext.<id>` = `{ "enabled": true }` starts it;
     - deleting the key disables it again.
  5. Document the key in `README.md` (the manifest table) and in the extension model in `AGENTS.md`, in one line each.
- **Acceptance:** `go vet ./... && go test ./...` pass, and `go test -race ./core/hub/...` passes.
- **Don't:** change how `config.ext.<id>` works when present, or touch other extensions' manifests.

#### T02: SDK: reserved channel ids

- **Why:** a channel named like an extension-level collection (`input`) would have the purge delete that collection. OGraf has the same hole with `presets`.
- **Read first:** `sdk/node/channels.js` (purge at lines 58–62), `sdk/node/values.js`, `sdk/node/host.js`, `ext/ograf/state.js:28` (`RESERVED_RENDERERS`), `test/params.test.mjs` (the unit-test style).
- **Do:**
  1. In `channels.js`, compute the reserved ids from the manifest's `properties` patterns. For every pattern `<id>.<seg>.…` whose second segment `<seg>` is a literal (not `*` or `>`), `<seg>` is reserved.
  2. Reject a reserved id before any listener runs: restore the previous value (or delete it), and emit `event.<id>.error` with `code: "reserved"` and `address: channel.<id>.<seg>`.
  3. Never purge `<id>.<reserved>.>`.
  4. Export a helper `reservedChannelIds(manifest)` for panels.
  5. Add a unit test file `test/channels-reserved.test.mjs`.
- **Acceptance:**
  - a write to `channel.ograf.presets` is rejected and `ograf.presets.*` survives;
  - normal channels still work;
  - `npm test` is green.
- **Don't:** change the channel id regex, or OGraf's own `RESERVED_RENDERERS` logic.

#### T03: OGraf: transparent renderer output

- **Read first:** `ext/ograf/renderer.html` (lines 1–30), `ext/ograf/renderer.js`, `ext/ograf/manifest.json` (`outputs`), `public/presenter.js:76–89` (the existing `bg=transparent`), `ext/ograf/README.md`.
- **Do:**
  1. When `?bg=transparent` is present, add the class `transparent` to `<html>` before the first paint, with CSS `html.transparent, html.transparent body { background: transparent }`.
  2. Add a manifest output `{ "id": "key", "channel": true, "url": "renderer.html?renderer={channel}&bg=transparent" }` with locale `outputs.key` ("Renderer (transparent)" / "Renderer (priehľadný)").
  3. Update the comment at the top of `renderer.html` and `ext/ograf/README.md`.
- **Acceptance:**
  - in headless Chrome, `getComputedStyle(document.documentElement).backgroundColor` is `rgba(0, 0, 0, 0)` with the flag and black without it;
  - the Web panel's ★ menu lists the new output.
- **Don't:** change the default (black) behaviour or preview mode.

#### T04: Engine skeleton + `ext/gst` extension

- **Read first:**
  - `core/hub/runtime.go:30–122` (backend forms, platform keys `<goos>-<goarch>`);
  - `core/hub/process.go` (the env vars, the ready message `ext.<id>.ready` `{ "pid": N }`, where the pid must match);
  - `core/hub/supervisor.go` (shutdown: `ext.<id>.shutdown` + stdin EOF, TERM at 1.5 s, KILL at 3 s);
  - `core/hub/watch.go` (a binary in the extension folder restarts it);
  - `ext/displays/manifest.json` (a dependency-status pattern);
  - §2.7.
- **Do:**
  1. Create a Cargo binary crate `ext/gst/engine` named `gst-host`, with `.cargo/config.toml` setting `[build] target-dir = ".target"`.
     - Dependencies: gstreamer (feature `v1_24`), gstreamer-app, gstreamer-video, gstreamer-audio, gstreamer-controller, gstreamer-rtsp-server, gstreamer-webrtc, gstreamer-sdp, gst-plugin-inter, gst-plugin-livesync, gst-plugin-fallbackswitch, async-nats, tokio (full), serde, serde_json, anyhow, tracing, tracing-subscriber.
     - Use the newest `gst-plugin-*` release, with the gstreamer-rs version it depends on.
  2. In `main.rs`:
     - initialise GStreamer and register the static plugins (`gstrsinter::plugin_register_static()`, and likewise the others);
     - read `STUDIO_NATS_URL`, `STUDIO_KV_BUCKET` and `STUDIO_EXTENSION` (JSON; `config.rtspPort`, `config.gpu`);
     - connect;
     - publish `ext.gst.ready` with `{ "pid": <own pid> }`;
     - on `ext.gst.shutdown` or stdin EOF, set every pipeline to NULL and exit 0 within 1 s;
     - log to stderr through `tracing`.
  3. Write `ext/gst/manifest.json`:
     - id `gst`, `"enabled": false`;
     - `backend` = `{ "command": { "darwin-arm64": "bin/darwin-arm64/gst-host", "linux-amd64": "bin/linux-amd64/gst-host", "linux-arm64": "bin/linux-arm64/gst-host", "windows-amd64": "bin/windows-amd64/gst-host" } }`;
     - `config` = `{ "rtspPort": 8554, "gpu": "auto" }`;
     - properties for every §2.3 key: `persist:false`, with `readOnly` on the status, devices and `.status` keys.
  4. Add locales en/sk for the name and description.
  5. Write `ext/gst/install.mjs` (plain Node): run `cargo build --release` in `engine/`, then copy the binary to `ext/gst/bin/<goos>-<goarch>/gst-host[.exe]` as `*.tmp`, then rename.
  6. Add `ext/gst/bin/`, `ext/gst/runtime/` and `ext/gst/engine/.target/` to `.gitignore`.
  7. Write `ext/gst/README.md`: what it is, the §2.7 setup, how to build and install, and a "Spike results" section with empty headings S1–S6.
- **Acceptance:**
  - `node ext/gst/install.mjs` produces the binary;
  - in a scratch hub, writing `config.ext.gst` = `{ "enabled": true }` makes `ext.gst` `running` with the right pid;
  - disabling it makes the process exit within 1.5 s;
  - killing the hub makes the engine exit (stdin EOF).
- **Don't:** implement graphs or KV watching (that is T10/T11), or add a Node backend to `gst`.

#### T05: Easing + transport vectors (JS)

- **Read first:** `public/media-channel.js` (`mediaElapsed`, `mediaLimit`, `mediaEnded`, `MEDIA_DEFAULTS`), `ext/media/test/media-channel.test.mjs`, §2.4 (easing names).
- **Do:**
  1. Write `ext/playout/easing.js`: `export const EASINGS` (the 41 names) and `export function ease(name, t)` for `t` in 0..1 (Penner equations; §2.4 parameters). An unknown name is linear.
  2. Write `ext/playout/test/vectors/gen.mjs`, which writes:
     - `ext/playout/test/vectors/easing.json`: every name at t = 0, 0.1, …, 1;
     - `ext/playout/test/vectors/transport.json`: at least 40 cases of `{ live, now, duration, expected: { elapsed, limit, ended } }` computed with `public/media-channel.js`, covering paused, speed, loop, in/out and past-the-end.
  3. Write `ext/playout/test/easing.test.mjs`: monotonic ends, `ease(n, 0) = 0` and `ease(n, 1) = 1`, and the vectors matching.
- **Acceptance:** `node ext/playout/test/vectors/gen.mjs` is deterministic (two runs produce the same files), and `npm test` is green.
- **Don't:** change `public/media-channel.js`.

### M0: spikes

Each spike writes a throwaway example in `ext/gst/engine/examples/s<N>_*.rs` and fills in its heading in `ext/gst/README.md` with numbers, versions, the machine, and a pass or fail result. A spike that fails stops the line; report it.

#### S1: `glvideomixer` feasibility [hard]

- **Measured before this task, on this Mac (not the S1 result):** two live inputs (1920×1080 and 1280×720 at 50 fps) gave 100 frames in 2.28 s. Eight live 1920×1080 inputs gave 500 frames in 10.27 s, with 7.1 s of user CPU. Eight unclocked 1920×1080 inputs of 500 frames each took 1.97 s. The GL renderer is Apple M5 Pro, GL 4.1 Metal. Copy these numbers into the S1 heading of `ext/gst/README.md`.
- **Do:** a throwaway example, `ext/gst/engine/examples/s1_glvideomixer.rs`. The wgpu `s1_layermixer.rs` stays, and step 5 runs it for the comparison.
  1. Eight live 1920×1080 inputs at 50 fps, decoded from files (not `videotestsrc`), into `glvideomixer` with a 1920×1080@50 capsfilter, for 60 s.
  2. Four layers, each with a `glshader` pass doing crop, levels and a luma key, and a fifth layer with a wipe pass (the first Strom mask).
  3. The blend pairs normal, add, multiply and screen, each at 100% and 50% opacity, against reference pixels from the §2.4 formulas.
  4. Crop by the pad's `crop-*` against the same crop in a shader, and rotation by `gltransformation` against a shader rotation, to pick one.
  5. The comparison: run the same workload (step 1, and the blend, crop and key passes of steps 2 to 4) through the wgpu `layermixer` in `s1_layermixer.rs`. Record both side by side: throughput, latency, CPU and GPU time, and a capability table with one row per §2.4 property group, marked native, `glshader` pass, or not supported.
- **Pass:**
  - every frame arrives: no drops over 60 s, and the output holds 50 fps within 0.5%;
  - each shader pass matches its CPU reference within ±2/255;
  - normal and add match within ±2/255 at both opacities; multiply and screen match at 100%, and below that the premultiplied pass matches (the factor pairs and their error are recorded);
  - `gst.status.gpu` reports the GL renderer and version.
- **Record:** the GL renderer, the GStreamer version, the formats the bin accepts (for `LAYER_CAPS` in `ext/playout/server/graphs.js`), the CPU use and the latency, and the wgpu baseline from step 5 on the same machine and workload.
- **Don't:** write a mixer element of our own, or test a software GL path (A11).

#### S2: Browser sources

- **Do:**
  - render `http://127.0.0.1:<port>/ext/ograf/renderer.html?renderer=main&bg=transparent` (scratch hub, after T03) at 1920×1080 at 50 fps;
  - Linux: `wpesrc draw-background=false` with system-memory BGRA;
  - macOS: gstcefsrc built from source and run inside a `gst-host.app` bundle;
  - Windows: gstcefsrc.
- **Check:** alpha is preserved; the page connects to NATS; `document.hidden === false` (log it from a test page); CPU use; 20 start/stop cycles without a leak.
- **Pass:** alpha and animation work on Linux and on at least one of macOS or Windows. Record the CEF packaging steps.

#### S3: Live element add/remove [hard]

- **Do:** a playing `compositor` (standing in for `layermixer`) with 3 inputs. Add and remove a fourth branch (`videotestsrc ! queue` → a request pad) 100 times, using pad blocking (probes) for removal and `sync_state_with_parent` for addition.
- **Pass:** the output timestamps show no gap over 1 frame, no error message, and no growth in memory or threads.

#### S4: inter + livesync isolation

- **Do:** a source pipeline `videotestsrc ! intersink producer-name=x`, and a mixer pipeline `intersrc producer-name=x ! livesync ! compositor force-live=true` with the shared clock and base time. Set the source to NULL and back 20 times. Also route a mixer's output into a second mixer and measure the added latency. Also try changing `intersrc producer-name` while PLAYING.
- **Pass:** the mixer never stalls (the last frame is held), and a routed channel adds at most 1 frame. Record whether `producer-name` can change live.

#### S5: A/B preload + manual mix

- **Do:** foreground clip A playing; B (another clip) preloaded paused on its first frame through its own pipeline and intersink; a compositor crossfades with the alpha driven 0→1 by a 60 Hz property loop. When the mix reaches 1, release A.
- **Pass:** B starts from frame 0 at the moment of the take, with no black frame.

#### S6: WHEP through the hub mount

- **Do:**
  - a `webrtcbin` on a tee of `x264enc tune=zerolatency key-int-max=50 ! rtph264pay`;
  - the SDP offer and answer go through a tiny Node test backend mounted at `/spike/whep` (manifest `http`; bridge contract in `core/hub/httpserver.go:170-318`), which forwards to the Rust example over NATS;
  - Chrome plays it through a plain `RTCPeerConnection` WHEP client.
- **Measure:** glass-to-glass latency (a timestamp overlay) and the time to first frame.
- **Pass:** latency under 300 ms on a LAN, and first frame under 1.5 s.

### M1: `gst` engine

#### T10: KV watch, hub clock, status, devices

- **Read first:** §2.3 (time, owner, config); `public/bus-client.js:40–44, 109–135` (the clock rule); the `async-nats` jetstream `kv::Store::watch_with_history` docs.
- **Do:**
  1. `kv.rs`: open the bucket `STUDIO_KV_BUCKET`, and `watch_with_history("gst.graph.>")` with in-order delivery to a single reconcile task. Ignore keys ending in `.status`. Track the end of the initial replay (no more pending messages).
  2. `clock.rs`: the hub-clock sampler (§2.3), and `hub_ms_to_running_time(ms, base_time)`.
  3. `probe.rs`: write `gst.status` (EngineStatus; `elements` for every factory named in §2.5, §2.7 and the output encoders) at start and whenever it changes.
  4. A `GstDeviceMonitor` for Video/Source and Audio/Source writes `gst.devices` on start and on hotplug.
  5. `owner.rs`: watch `ext.>` status records and expose `is_idle(owner)`.
  6. Publish `ext.gst.ready` only after the initial replay has been handed to the reconciler.
- **Acceptance:**
  - Rust unit tests: the clock offset against a mocked `hub.time` (fixed RTT values) and the running-time mapping.
  - Manually: `gst.status` and `gst.devices` appear in the KV Browser of a scratch hub.
- **Don't:** build pipelines (T11).

#### T11: Build graphs from GraphSpec

- **Read first:** §2.3 GraphSpec; the gstreamer-rs `ElementFactory::make`, `Element::link_pads`, `pad-added` and request-pad APIs.
- **Do:**
  1. `props.rs`: convert JSON to a `glib::Value` through the property's `ParamSpec` (every type in §2.3). An unsupported type is an error that names the element and property.
  2. `graph.rs`: build a pipeline from the spec:
     - set props;
     - link the endpoints per §2.3, including request pads and the `name.video` / `name.audio` sometimes-pads linked on `pad-added`;
     - use the shared system clock with one base time and `start-time = NONE`;
     - set `state`.
  3. Watch the bus of each pipeline. On ERROR, set that pipeline to NULL, write `gst.graph.<g>.status` `{ state: "error", error }`, and retry after 2, 5, then 10 s (capped). Other pipelines are untouched.
  4. Write `status` on every state change. `since` is hub ms.
  5. Delete the key → the pipeline goes to NULL and is dropped, and the status key is deleted.
  6. For now, a changed spec rebuilds the whole graph; T12 replaces this.
- **Acceptance:** Rust tests with `videotestsrc`/`audiotestsrc` → `fakesink`/`appsink` graphs cover:
  - every prop type;
  - a request-pad link;
  - a `decodebin` sometimes-pad link on a generated file;
  - error isolation (one bad graph, one good graph that keeps PLAYING).
- **Don't:** implement taps, meters, mounts or tweens.

#### T12: Element-level reconciler [hard]

- **Read first:** the S3 findings; T11 code; GStreamer "Pipeline manipulation" (dynamic pipelines, blocking probes).
- **Do:** replace the rebuild in T11 with a diff of the old spec against the new one:
  - **Added element:** create it, add it, link it, then `sync_state_with_parent`.
  - **Removed element:** block its upstream src pads with an IDLE probe, unlink, release request pads, set it to NULL, and remove it.
  - **Changed factory:** remove, then add.
  - **Changed static props:** set them in place.
  - **Changed links:** unlink and relink, blocking the upstream pad while doing so.
  - **Changed `state`:** apply it.

  Also:
  - hold prop groups for elements that don't exist yet, and apply them when the element appears;
  - set an idle owner's graphs to NULL (`idle`) and restore them when the owner is back.
- **Acceptance:**
  - Rust tests replay a sequence of specs, and the running element objects keep their identity for untouched names;
  - a playing `compositor` graph survives 100 add/remove cycles of one branch with no output gap over 1 frame (the S3 method);
  - owner idling works with a fake `ext.<owner>` record.
- **Don't:** change the spec format.

#### T13: Prop groups + tweens

- **Read first:** §2.3 PropGroup; `ext/playout/test/vectors/easing.json`; the `gstreamer-controller` crate (`InterpolationControlSource`, `DirectControlBinding`).
- **Do:**
  1. Watch `gst.graph.<g>.prop.<el>[.<pad>].<group>`, using token count to tell element from pad.
  2. Without a tween, set the values. With a tween:
     - on any element or pad, `glvideomixer` pads included (A11), bind a GstController control source with points at `start` and `start + duration` in running time, using `hub_ms_to_running_time`, plus samples of the easing between them (amendment A9).
  3. Write `src/tween.rs`, the Rust easing (41 names) tested against `ext/playout/test/vectors/easing.json`.
  4. Keep the last-revision-wins rule per property.
- **Acceptance:**
  - the easing vectors match within 1e-9;
  - an integration test animates a `videobalance` `saturation` with a tween and samples it at 3 running times;
  - a tween that has already run out at replay lands on its final value.

#### T14: Transport following

- **Read first:** §2.3 Transport; `public/media-channel.js`; `ext/playout/test/vectors/transport.json`.
- **Do:** `transport.rs`:
  - port `mediaElapsed`/`mediaLimit`/`mediaEnded` and test them against the vectors;
  - per graph with a transport key, seek (`FLUSH | ACCURATE`) on change, check drift every 500 ms, handle the limit (loop or hold), and pause or play to match `paused`;
  - report `position` and `duration` in the status.
- **Acceptance:**
  - the vectors pass;
  - a test with a generated 10 s clip (`videotestsrc num-buffers` → `mp4mux`): write `{ position: 3, startedAt: now, paused: false }`, then after 1 s the status position is 4 ± 0.1;
  - pausing holds the frame;
  - `loop` wraps.

#### T15: Taps, meters, telemetry

- **Read first:** §2.3 tap/meter; `ext/dmx/backend.js:90` (how hub clients publish bytes); `public/payload.js` (bytes are `application/octet-stream`).
- **Do:**
  - **Tap:** an appsink with `tap` gets a scaler and `jpegenc` inserted before it (or configures the appsink caps for jpeg), throttled to `fps`; it publishes bytes with the header `Content-Type: application/octet-stream`.
  - **Meter:** collect `level` element messages (set `post-messages=true`, `interval` 40 ms) and publish the packed frame.
  - **Telemetry:** publish `gst.event` on errors, warnings, EOS and state changes. Engine-level failures (a missing factory) go to `event.gst.error` with the hub event shape (`{ level, message, code, address, time }`).
- **Acceptance:**
  - a test subscriber receives JPEG bytes that start with `FF D8`;
  - meter frames have length `4 × elements`;
  - a graph with an unknown factory produces both a graph error and `event.gst.error`.

#### T16: RTSP mounts

- **Do:** start an `RTSPServer` on `config.rtspPort`. A graph with `mount` becomes a shared `RTSPMediaFactory` whose launch is built from the spec (the same element builder). Payloaders are named `pay0`/`pay1`. Removing the key unmounts it.
- **Acceptance:** `gst-launch-1.0 rtspsrc location=rtsp://127.0.0.1:<port>/test ! fakesink` receives buffers from a `videotestsrc ! x264enc ! rtph264pay name=pay0` mount.

#### T17: `glvideomixer` graph and layer passes v1 [hard]

- **Read first:** the S1 findings; §2.4; `gst-inspect-1.0 glvideomixerelement` and `glshader`; Strom's `strom/backend/src/gst/shaders/glsl/` for any pass it ports (the licensing rules in `STROM.md`). The wgpu `ext/gst/engine/src/layermixer/` is a reference for behaviour only.
- **Do:** implement §2.4 for phase-2 scope:
  - identity, transform without perspective, crop, opacity and visibility, mapped to the pad properties;
  - `key-mode` none (the source's own alpha);
  - blends normal, add, multiply and screen (the premultiplied pass below full opacity);
  - transitions cut, mix and dip;
  - the GstController tween path for every easing;
  - the `glshader` pass builder: one fragment shader per layer, generated from its properties, with its uniforms;
  - `gst.status.gpu` (A6, A11) and `probe` reporting the GL renderer.

  The §2.4 contract has no `adapter` or `adapter-info` properties (A11); the wgpu element keeps its own.
- **Don't:** delete, extend or graph-use the wgpu element (it is the comparison baseline); add a software fallback; implement the full key set, levels, perspective, clip, wipes or the full blend list (T34).
- **Acceptance:** `cargo test` on the Mac, with reference images generated there and read back from GL, within ±2/255. They cover: a centred half-size box; a 45° rotation; a crop; each blend mode at 100% and 50%; a mix at 0.5; a dip at 0.25 and 0.75; a tween sampled at three running times against the easing vectors. CI runs the tests that need no GPU.

#### T18: Engine integration test

- **Do:** `ext/gst/test/gst-workflow.test.mjs` (skipped when `ext/gst/bin/<target>/gst-host` is missing):
  - start a scratch hub and enable `gst`;
  - write a graph `test=bars` (`videotestsrc is-live ! videoconvert ! appsink` with a tap);
  - assert the status reaches `playing` and that JPEG frames arrive on the tap subject;
  - write a prop group and assert it is applied (read back through a `.status` debug field, or a tap pixel);
  - kill `gst-host` (SIGKILL), and assert the hub restarts it and the graph returns to `playing` with no client involvement.
- **Acceptance:** the test passes locally and is skipped cleanly without the binary.

### M2: `playout` core

#### T20: Manifest, locales, backend wiring

- **Read first:**
  - `ext/media/manifest.json` and `ext/media/backend.js` (channels, params, commands, presenter);
  - `ext/ograf/manifest.json` (`http`, `outputs`, `contributes`, `$defs`);
  - `sdk/node/host.js` (the `ctx`);
  - §2.5.
- **Do:**
  1. Write `ext/playout/manifest.json`:
     - `"enabled": false`;
     - `backend: "backend.js"`;
     - `properties` for every §2.5 key, with full schemas (no `oneOf`; `$defs.producer` and `$defs.transition`), `titleKey`s, `readOnly` and `persist`, and `x-ui.remote` on input and producer pickers;
     - `commands` per §2.5, with `$defs.layerArg`;
     - `events`, including the streams with `subject`;
     - `outputs` with `view` (`"channel": true`);
     - `http: ["/playout/whep"]`;
     - `contributes` per §2.5.
  2. Write `locales/en.json` and `sk.json` with every title.
  3. Write `backend.js`:
     - `ctx.channels` for `channel.playout.*`, seeding `main` (1920×1080, 50 fps, 48000 Hz, 2 channels, `tally: true`);
     - `ctx.params` handlers that only store for now;
     - reject input ids `master` and `live`;
     - the `playout.schema` endpoint;
     - mirror `gst.status` + `ext.gst` into `playout.engine`.
  4. Write `ext/playout/README.md` as a skeleton.
- **Acceptance:**
  - a scratch hub with `playout` enabled shows `running`;
  - the KV Browser renders a form for every key;
  - an invalid write (`volume: "loud"`) is restored with `event.playout.error`.

#### T21: `graphs.js` (pure)

- **Read first:** §2.3 GraphSpec, §2.5 Producer table, `gst.status` (`browser`, `encoders`, `elements`).
- **Do:** `ext/playout/server/graphs.js` exports pure functions that return `{ key, value }` lists:
  - `inputGraph(id, input, status)`:
    - `srt` and `uri` use `fallbacksrc uri=…` with `timeout`, `restart-timeout` and `retry-timeout`. `rtsp` uses `rtspsrc` with `protocols` (`tcp` for transport `tcp`, otherwise `udp+tcp`), and a `decodebin` on each stream (amendment A10). A networked input takes its record's `latency` as its fixed latency, which never grows automatically (amendment A3);
    - `device` uses the device's `element` and `props`;
    - video → `videoconvert` → intersink `in=<i>=v`, audio → `audioconvert` → capsfilter (F32LE, interleaved) → intersink `in=<i>=a`; the channel graph resamples once to its `sampleRate` and converts to its `audioChannels`.
  - `producerGraph(c, n, side, producer, status)` for `media`, `page` and `transport` (§2.5).
  - `channelGraph(c, channel, layers, status)`:
    - for each layer side: intersrc → `queue` → [`glshader` pass, if the side has an effect] → `glvideomixer` `sink_%u` with the identity props (no livesync, amendment A2);
    - `glvideomixer` → capsfilter (`width`, `height`, `framerate`, RGBA) → `queue` → intersink `ch=<c>=v`;
    - audio, per layer side (§2.5 Audio): intersrc → `audioconvert` → `audioresample` → capsfilter `acaps_<n>_<side>` (`audio/x-raw,format=F32LE,layout=interleaved,rate=<sampleRate>,channels=<audioChannels>`, the channel's format, since `audiomixer` does not convert rates) → `volume` name `vol_<n>_<side>`. A layer with no audio side gets a silent `audiotestsrc` `silence_<n>` through a capsfilter `silcaps_<n>` with the same caps. The two sides of a layer meet in a per-layer `audiomixer` `amix_<n>` → `level` `lv_<n>` (the layer meter). The layer levels feed the channel `audiomixer` → capsfilter `acaps` (the same caps) → `volume` `master` → `level` → intersink `ch=<c>=a` (the master meter; ST03 replaces this `level` with the master processor chain). The per-side strip (gate → compressor → EQ, before the `volume`) joins this graph with ST04, and the master processor with ST03, once ST01 links `strom-dsp`;
    - a `color` producer is a `videotestsrc` inside this graph.
  - `outputGraph(c, o, output, status)`:
    - `srt`: encoder → `h264parse` → `mpegtsmux` → `srtsink uri` (mode caller or listener, `latency`, `passphrase`);
    - `rtmp`: `flvmux streamable=true` → `rtmp2sink location=<url>/<key>`;
    - `rtsp` `serve`: a graph with `mount: "/<c>/<o>"` and `pay0`/`pay1`;
    - `rtsp` `push`: `rtspclientsink location`.
  - `ENCODERS`: a per-platform preference table with each encoder's property mapping. Verify every property name and unit with `gst-inspect-1.0` and put the source in a comment.
    - `vtenc_h264_hw` (`realtime`, `allow-frame-reordering=false`, `max-keyframe-interval`, `bitrate` kbps);
    - `nvh264enc`, `qsvh264enc`, `mfh264enc`, `vah264enc`, `x264enc` (`tune=zerolatency`, `speed-preset`, `key-int-max`, `bitrate` kbps), `openh264enc` (`bitrate` bps);
    - AAC: `avenc_aac`, `fdkaacenc`, `voaacenc`; Opus: `opusenc`.

  Graph ids follow §2.3 (`playout=in=<i>`, `playout=ly=<c>=<n>=<side>`, `playout=ch=<c>`, `playout=out=<c>=<o>`).
- **Acceptance:** `ext/playout/test/playout-templates.test.mjs` covers every kind, with snapshot-style assertions on factories, key props and links; encoder choice under fake statuses for macOS, Windows and Linux; and the software-only GPU case.
- **Don't:** do any I/O in this module.

#### T22: `layers.js` + `transport.js` (pure)

- **Do:**
  - `layers.js` maps layer keys to prop groups on the channel graph's `glvideomixer` pads, with keys `gst.graph.playout=ch=<c>.prop.mix.<pad>.<group>`. Groups are named after the playout key (`transform`, `levels`, `look`, `transition`, `visibility`). A `tween` becomes `{ startedAt: <hub ms of the write>, duration, easing }`. `transform` maps to the §2.4 names: normalized fields, rotation in degrees, crop in fractions.
  - `transport.js` maps the layer transport keys to `gst.graph.playout=ly=…=a.transport`.
- **Acceptance:** `ext/playout/test/playout-layers.test.mjs` covers the mapping for every field, tween origins, and the defaults (full frame).

#### T23: `derive.js`

- **Read first:** `sdk/node/kv` usage in `ext/media/backend.js`; §2.2 (recovery).
- **Do:**
  - compute the full desired key set from playout state with T21/T22;
  - diff it against the last written set and the current `gst.graph.*` keys with owner `playout`;
  - write only what changed: fast groups with `kv.set` (latest-wins), others with `kv.put`;
  - delete stale keys;
  - at startup, read every `gst.graph.*` key, adopt those with owner `playout` that match, and delete the rest of playout's;
  - route `gst.graph.*.status` and `gst.event` to `playout.input.<i>.status`, `playout.<c>.output.<o>.status` and `event.playout.input` / `.output`.
- **Acceptance:** unit tests with a fake KV:
  - an unchanged state writes nothing;
  - a single transform change writes exactly one key;
  - a restart with the same state writes nothing;
  - a removed layer deletes its keys.

#### T24: Layer state machine + commands

- **Read first:** §2.5 (producer, next, transition, mix, on/fade, LayerLive), §2.6, `sdk/node/presenter.js` (writing read-only `live` with `params.set`), `sdk/node/commands.js`.
- **Do:** `server/layer.js`, one machine per layer:
  - **Take:** a `producer` write takes with its transition, or cuts.
    - Allocate side `b`, preload it, and wait until its graph is `playing` or `paused` (timeout 3 s; on timeout, take anyway).
    - Animate `transition-position` 0→1 with a tween.
    - At the end, side `b` becomes the new `a` (swap the side assignments, not the graphs). If `swap` is set, the old producer goes to `next`.
  - **`next`:** preloads side `b`.
  - **`play`/`cut`:** take `next`.
  - **`mix` writes:** set `transition-position` directly. Reaching 1 completes the take; going back to 0 cancels it.
  - **`auto`:** on `gst.event` EOS for the foreground, take `next`.
  - **`on`/`fade`:** a tween on `visibility`.
  - **`stop`:** take null.
  - **`clear`:** delete the layer's keys.
  - **`live`:** write it at the start and end of every change, using hub `bus.now()` for `startedAt`. At startup, complete changes whose time has already run out.

  Serve `play`, `cut`, `stop`, `pause` and `clear` with `ctx.commands.registerAll`.
- **Acceptance:** `ext/playout/test/playout-layer.test.mjs` with a fake engine (status follows writes) covers: cut, mix completion, `next` + `play` with swap, `mix` to 1 and back to 0, `auto` on EOS, fade, stop, clear, restart completion, and a transition interrupted by another take (the newest wins).

#### T25: Inputs

- **Do:**
  - an input runs (its graph exists) while it is referenced by any layer's `producer`/`next` (resolving routes once T32 lands) or `always: true`; listeners (`srt` `mode: listener`, `whip`) default to always;
  - status from the graph status;
  - lost/back events;
  - the reserved ids from T20.
- **Acceptance:** unit tests for the reference counting; integration with an SRT listener input fed by `gst-launch-1.0 videotestsrc ! x264enc ! mpegtsmux ! srtsink uri=srt://127.0.0.1:<p>` reaching `live`.

#### T26: Outputs SRT/RTSP/RTMP

- **Do:**
  - `on: true` creates the output graph, `on: false` deletes it;
  - status: `starting` → `live` once the sink reports PLAYING and bytes flow (stats), `retry` with backoff 2/5/10 s on error;
  - `layers: [min, max]` uses a sub-mix (T32); until then, reject it with an error.
- **Acceptance:** an integration test reads the SRT listener output with `srtsrc … ! tsdemux ! fakesink` and the served RTSP output with `rtspsrc`; RTMP is tested against a local server if one is available (document how), otherwise skipped with a message.

#### T27: Tally + channel live

- **Do:** `server/tally.js` (pure):
  - from all layer `live` records, compute per channel the visible inputs (layer `on` true with visibility > 0, or a foreground at transition position < 1) and the next inputs;
  - routes are resolved recursively, with a cycle guard;
  - only `tally: true` channels feed `playout.input.<i>.tally`;
  - write `playout.<c>.live` and the tally keys only when they change.
- **Acceptance:** unit tests: direct, routed, nested route, cycle, `tally: false`, and mid-transition (both inputs on program).

#### T28: Audio basics + meters

- **Do:**
  - layer `volume` and `master` become `volume` element prop groups (dB to linear);
  - audio follows the transition (the `vol_<n>_a`/`b` crossfade tweened alongside `transition-position`);
  - the meter stream `playout.<c>.meter` from the `meter` spec: one frame of `[layers in order…, master]`.
- **Acceptance:** an integration test checks that the meter frame length matches, and that a `−∞` volume reads as peak byte 0.

#### T29: Cue contributions

- **Read first:** `ext/media/manifest.json:13–23`, `ext/rundown/address.js`, `ext/rundown/common.js`.
- **Do:** the §2.5 contributions, with locales `contributes.rundown.cue.<id>`. The `layers` and `outputs` panels drag exact addresses with `ctx.ui.cueDrag` (wired in T2B/T2C).
- **Acceptance:** the Rundown Cue panel's Add menu lists the items, and a cue with `play` and then `take` works in the workflow test.

#### T2A: Playout workflow test

- **Do:** `ext/playout/test/playout-workflow.test.mjs` (skipped without the engine binary). Scenarios:
  1. **Take:** a `color` on layer 10, a `media` clip (generated) as `next`, then `command.playout.play`. `live` flips after `duration`, `swap` refills `next`, and a tap on `ch=main` shows the mix ratio at the midpoint within ±10%.
  2. **Tween:** a `transform` with a tween; the box position sampled from a tap at 3 times matches the easing vectors within 2 px.
  3. **Tally:** the tally keys are correct.
  4. **Outputs:** SRT and RTSP outputs are readable.
  5. **Engine crash:** with playout disabled, kill `gst-host`; the engine alone rebuilds every graph (taps resume).
  6. **Playout crash:** kill the playout backend; the SRT output never drops (the reader sees continuous PTS), and the restarted playout writes no `gst.*` key (watch counts).
- **Acceptance:** the test passes locally.

#### T2B: Panels `inputs` and `outputs`

- **Read first:**
  - `ext/dmx/panels/faders.js` (structure, `ctx.backend`, the offline banner);
  - `ext/ograf/panels/sources.js` (header, `channelPicker`);
  - `public/table.js`;
  - `public/schema-form.js` (whole-record forms);
  - `public/layout-engine.js:933–1019` (the header API);
  - AGENTS.md UI rules.
- **Do:**
  - **`inputs`:** a table (name, kind, a status LED via `<sc-led>`, tally as a row bar: red program, green preview); add (header menu by kind, and a **From output page** group listing the enabled extensions' output pages — an OGraf renderer becomes a `page` input with its `pageUrl` and channel size), edit (expandable row with a schema form) and remove (held).
  - **`outputs`:** per channel (`channelPicker`), a table (name, kind, status with the live state in red, kbps), an on/off `<sc-toggle>` where turning off is held, add, edit and remove.
  - Both show a notice when `playout.engine.state` is not `running`, and when the GPU is software.
- **Acceptance:**
  - a headless Chrome test (pattern: `ext/rundown/test/rundown-panels.test.mjs`) with zero console errors;
  - adding an SRT input writes a valid record;
  - adding an OGraf renderer output page writes a valid `page` input;
  - toggling an output writes `.on`.

#### T2C: Panel `layers` (no preview yet)

- **Do:**
  - `channelPicker` in the header, plus an add-layer menu;
  - one row per layer, sorted by z-order descending: label, producer summary, `next` summary, `on` toggle, transport mini-controls (play/pause, position) for media, blend select, `volume` `<sc-fader>`;
  - an expandable row with schema forms for `transform`, `key`, `levels` and `transition`;
  - row actions: `play` (take next), `stop`, `clear` (held);
  - dropping a media library item or output (`ctx.ui.cueDrag` payloads) onto a row writes `next`;
  - live state colours: a red bar for visible layers with a tally-channel producer, green for a loaded `next`.
- **Acceptance:** the Chrome test passes, and every control writes the right key (assert KV).

#### T2D: Panel `switcher`

- **Do:**
  - the panel's `ctx.state` holds `{ channel, bus: 10, keys: [20, 30], black: 1000 }`, edited from a header menu;
  - two rows of buttons, from inputs: **program** writes `producer` with a cut, and is red when it is the foreground; **preview** writes `next`, and is green when it is next;
  - CUT and AUTO buttons (the most prominent), running `cut`/`play` with `{ channel, layer: bus }`; `ctx.commands.context` supplies the same for the keys `c`/`a`;
  - a T-bar `<sc-fader>` writing `…layer.<bus>.mix` with `kv.set`;
  - transition style, duration and easing in the header, writing `…layer.<bus>.transition` (with `swap: true` enforced);
  - key buttons toggling `…layer.<k>.on`, and a black button toggling the black layer (creating the colour producer if missing);
  - number keys 1–9 set preview (panel-local `define()`/`handle()`).
- **Acceptance:** the Chrome test: preview, AUTO, the tally flip, a T-bar drag to 1 completing the take, and the key toggle.

#### T2E: Docs

- **Do:**
  - `README.md`: a playout section (keys, subjects, commands, install per OS from §2.7) and a `gst` section.
  - `AGENTS.md`: the repository map entries for `ext/gst` and `ext/playout`, plus a short rationale paragraph (declarative engine, two extensions, the `glvideomixer` GL mixer with GLSL passes, GPU required).
  - `ext/playout/README.md`: concepts, a CasparCG mapping table (`PLAY`, `LOADBG`, `MIXER FILL`/`OPACITY`/`KEYER`, `route://`, consumers → keys) and the §2.6 switcher table.
- **Acceptance:** the docs match the code (check every key name).

#### S7: Measure the KV hop

- **Do:** measure from a panel-style `kv.set` of `…layer.10.mix` to the change in tapped output, at a 60 Hz write rate, on a laptop.
- **Pass:** median under 40 ms and p95 under 80 ms. Record the result in `ext/playout/README.md`.

### M3: preview, routing, multiview, full layer set

#### T30: WHEP end to end + `view.html`

- **Do:**
  - **Engine:** the `gst.webrtc.offer`/`close` service per §2.3 (`webrtcbin`, `bundle-policy max-bundle`, host candidates only, gathering ≤ 2 s, a keyframe on join, session cleanup when ICE fails or disconnects).
  - **Playout:** `server/whep.js` implements §2.5 HTTP: it ensures and removes `wr` graphs and keeps a session table.
  - `ext/playout/whep-client.js` (a browser WHEP client: recvonly video + audio, DELETE on close, retry with backoff).
  - `view.html?channel=` (fullscreen `<video>`, muted autoplay through `@studio/media-play`).
- **Acceptance:** a Chrome test: `view.html` plays (`currentTime` advances, `getStats` `framesDecoded` grows), DELETE removes the session, and the graph disappears 10 s after the last viewer.

#### T31: Previews + direct manipulation

- **Do:**
  - the `layers` and `switcher` panels show a WHEP preview of the channel (and the bus layer's `next` for the switcher's preview);
  - in `layers`, an overlay of boxes per layer from `transform`, interpolated with `easing.js` during tweens;
  - drag, resize, rotate and crop handles write `transform` with `kv.set` (no tween while dragging);
  - keyboard nudge with the arrows.
- **Acceptance:** the Chrome test checks that dragging writes the expected normalized values.

#### T32: Route producers + compositions

- **Do:**
  - `route` producers with `channel`, `layer` and `background` (intersrc of the right producer name);
  - `layers: [min, max]` as a sub-mix graph `playout=sub=<c>=<min>=<max>` (a `glvideomixer` fed by the same intersrcs);
  - used by route ranges and by output `layers` (T26);
  - tally resolves routes; a cycle is rejected with `event.playout.error`.
- **Acceptance:** unit tests plus a workflow test: a PiP composition channel routed into `main` layer 10 shows both inputs as program tally.

#### T33: `grid`, overlay, `multiview` panel

- **Do:**
  - `ext/playout/multiview.js` (pure): layouts `2x2`, `3x3`, `4x4`, `1+4`, `1+5`, `2+8` → cell rects (normalized);
  - the `grid` command writes the layers (route or input producers, transform cells, `label`s) and, with `overlay`, a top `page` layer `overlay.html?channel=<c>`;
  - `overlay.html` draws labels, tally borders (red/green from `playout.input.*.tally`), meters (`playout.<c>.meter`) and a clock (`bus.now()`), with a transparent background;
  - the `multiview` panel: WHEP of the multiview channel, with hit regions from `multiview.js`. The panel state holds the target `{ channel, layer }`: a click writes the target's `next`, a double-click runs `cut`. A layout editor runs `grid`.
- **Acceptance:** unit tests for the layouts; a Chrome test where a cell click writes `next`; Displays can open `view.html?channel=<multiview>` (manual check documented).

#### T34: Mixer v2: transitions, keys, full blend set [hard]

- **Read first:** Strom's `strom/backend/src/gst/shaders/glsl/wipe_*.glsl` and `master_*.glsl` (ST06, ST07), and `look_chroma_key.glsl` and `stinger_matte.glsl` (keys). The licensing rules at the top of `STROM.md` apply to every port.
- **Do:** the rest of §2.4, each feature as a `glshader` pass:
  - luma, chroma and matte keys (matte = the layer above as a mask), with the spec's key parameters;
  - levels;
  - perspective (corner pin) and clip;
  - all 18 blend modes (premultiplied below full opacity);
  - wipe (SMPTE patterns 1–8 and 21–24 minimum, softness, border), push and slide, and sting (T50).

  Playout maps the `key`, `levels` and `transition` styles accordingly. Record each port in `ext/gst/THIRD_PARTY.md`.
- **Acceptance:** reference-frame tests for each feature on the Mac's GPU, matched against a CPU reference within ±2/255.

### M4–M6 (outline; expand each into the template above before assigning)

- **T40 NDI** in/out (`gst-plugin-ndi` linked statically; needs the NDI runtime; `ndisrc`/`ndisink`; the multiview as NDI).
- **T41 WHIP** ingest (input kind `whip` through the same HTTP mount) and WHIP out (`whipclientsink`).
- **T42 `record`** output (fragmented MP4 into `files/playout/recordings/<c>-<date>.mp4`).
- **T43 `audio` panel** (layer faders, meters, master).
- **T44 Output stats** (kbps, drops) in status and `playout.stats`.
- **T50 Stingers** (an overlay clip with a mask track).
- **T51 Zero-copy GPU interop** (IOSurface/Metal, D3D12 shared, dmabuf/Vulkan).
- **T52 DeckLink** in/out with fill + key (`keyer-mode`), genlock, interlaced, 8/16 audio channels.
- **T53 Native `screen` output** (fullscreen or a window on a chosen monitor, in the Displays screen order).
- **T54 Shared encodes** across outputs; 4K performance.
- **T55 Browser sources in a second engine instance** over `unixfdsink`/`unixfdsrc`.
- **T56 CI:** engine builds on native runners, per-target payloads (`core/release/main.go` `writePayload`), gstcefsrc assets.
- **T57 Install docs** and the bundled relocatable GStreamer runtime asset (`ext/gst/runtime/<target>/`; on macOS, link against the official framework through `@rpath`).
- **T60 (optional) AMCP compatibility:** `PLAY`, `LOADBG`, `STOP`, `CLEAR`, `MIXER`, `CALL`, `INFO` on :5250, mapped onto the same KV writes.
