# STROM: what to adopt from Strom, Open Live and strom-dsp

Strom is Eyevinn's GStreamer media engine. Open Live is its orchestration layer. `strom-dsp` is a
standalone Rust audio DSP library with a GStreamer plugin. Strom is not a drop-in engine for Studio Hub,
Open Live is a second control plane, and `strom-dsp` is the part that fits directly.

This document is a **companion to `PLAYOUT.md`**, not a replacement. It turns the assessment into
implementation tasks. Each task names the `PLAYOUT.md` task it feeds or amends. The `PLAYOUT.md` spec
stays the contract; a task amends it only where its **Do** says so.

**Verdict in one line:** adopt `strom-dsp` as the only new code dependency; port the stinger planner and
selected shader math; use the NDI, DeckLink, SRT, WHEP and installer work as recipes; do not adopt Strom
as the engine, its block framework, its REST/WS control plane or its UI.

## 0. How to use this document

You implement **one task** from §3. To do it:

1. Read `AGENTS.md` fully, then `PLAYOUT.md` §0–§2. Its rules override convenience.
2. Read this document's §1 and the task's **Read first** list before writing code.
3. Do only your task. Its **Don't** list is binding. If you notice other problems, list them in your
   report and leave them alone.
4. Run every **Acceptance** check. Report the files you changed, each command with its output, and
   anything skipped or failing. Never report a check as passing if you did not run it.

Task sizes are S (under half a day), M (1–2 days) and L (3+ days). Tasks marked **[hard]** need
GStreamer, GPU or audio-DSP internals; assign them to a stronger agent or pair them with a review.

### Where the upstream code is

The assessment used these checkouts (not vendored into this repo):

```
strom/          https://github.com/Eyevinn/strom          (reference, commit b06d0a9)
strom-dsp/      https://github.com/Eyevinn/strom-dsp      (dependency candidate, commit 3309b00)
open-live/      https://github.com/Eyevinn/open-live      (reference only)
open-live-studio/ https://github.com/Eyevinn/open-live-studio (reference only)
```

The paths in **Read first** are relative to those checkouts. If a path moved upstream, read the code
around it; upstream says its code is the source of truth and its docs drift.

## 1. Rules for these tasks

These are in addition to `PLAYOUT.md` §1.

- **One new dependency only.** `strom-dsp` and `gst-plugin-stromdsp` may be linked. No Strom backend
  crate, no `strom-types`, no block framework, no Axum server, no egui.
- **Pin the revision.** `strom-dsp` is `publish = false`; depend on a git revision, never a branch. If a
  build must be offline, vendor the two crates under `ext/gst/engine/vendor/` with their licenses.
- **Copy means port, not paste.** A port keeps the upstream copyright and license header on the copied
  routine and records the source path and revision in `ext/gst/THIRD_PARTY.md`. A recipe is rewritten
  against `GraphSpec`; it keeps no Strom types.
- **AI-authored upstream.** Strom's docs say the code is the source of truth and much of it is
  AI-authored. Treat every copied routine as unreviewed until its tests pass here. Do not trust a
  comment over a measurement.
- **No second control plane.** State stays in KV under the owner's namespace; commands stay NATS
  requests; events keep the `event.<origin>.<name>` shape. No REST/WS mirror, no CouchDB, no block
  registry, no auth, no MCP.
- **Audio format boundary.** The `stromdsp-*` elements take interleaved `F32LE`. Convert at the edges
  with `audioconvert`/`audioresample` and explicit caps. Never let the sample format leak into KV.
- **Latency is part of the contract.** Every DSP element that adds latency is measured and either
  compensated or covered by the A/V budget. "It sounds fine" is not a measurement.
- **Licensing.** GitHub reports Apache-2.0 for `Eyevinn/strom` and for `Eyevinn/strom-dsp`. This document said MIT OR Apache-2.0 for both: check the license files at the pinned revision before linking or copying. This repo's `package.json` says MIT, but the repo has no LICENSE file yet. The owner approved copying Strom's GLSL (GSTREAMER.md A11); whether the repo gets a LICENSE file is still open. Apache-2.0 requires the license text, the copyright notices and any NOTICE file in each distributed copy. Add them once in `ext/gst/third_party/` (one folder per upstream), not per file. Each port keeps its source header and is listed in `ext/gst/THIRD_PARTY.md` with its path and commit (GSTREAMER.md A11).
- **The spec moves with the code.** If a task adds or changes a KV key, bus subject, graph field,
  service or manifest schema, update `PLAYOUT.md` §2.3/§2.5 (and `GSTREAMER.md` while it mirrors it) in
  the same change. The "amends" label in a task names the task it feeds, not a licence to leave the spec
  stale.
- **No migrations or compatibility shims.** If a key or frame format changes, change it everywhere and
  reset scratch state.

### The four forms of adoption

| Form | Meaning | Examples |
| --- | --- | --- |
| **Dependency** | Link the actual crate | `strom-dsp`, `gst-plugin-stromdsp` |
| **Port** | Copy the logic or math, adapt to our types | stinger planner, wipe shaders, transition plan |
| **Recipe** | Rebuild the pipeline in `GraphSpec` | NDI, DeckLink, SRT, WHEP, CEF, installer |
| **Don't take** | Wrong layer for Studio Hub | block framework, REST/WS, storage, egui UI, auth, MCP |

## 2. Adoption map

| Upstream | What it is | Form | Studio target | Task |
| --- | --- | --- | --- | --- |
| `strom-dsp/crates/gst-plugin-stromdsp` | 12 audio elements: gate, compressor, EQ, limiter, ducker, de-esser, delay, stereo, cleanup, declipper, meter, broadcast processor | **Dependency** | master and per-layer audio (T28/T43) | ST01–ST05 |
| `strom/backend/src/blocks/builtin/mixer/`, `liveaudiorouter.rs`, `audioprocessor.rs`, `audiogain.rs`, `docs/AUDIO_MIXER_OPERATOR_GUIDE.md` | console architecture: channel strip, aux/group buses, PFL/AFL, tap points | **Reference** | audio contract and panel | ST02, ST05 |
| `strom/backend/src/gst/shaders/glsl/wipe_*.glsl` | 19 wipe kinds (15 shader files) | **Port** | `glshader` passes in the mixer v2 (T34; GSTREAMER.md A11) | ST06 |
| `strom/backend/src/gst/shaders/glsl/master_*.glsl`, `look_*.glsl` | 11 master FX (10 files) and 15 looks | **Port (selected)** | master FX after T34 | ST07 |
| `strom/backend/src/gst/transitions/plan.rs` | pure transition planning (pad actions, morph) | **Port** | transition scheduling | ST06 |
| `strom/backend/src/stinger/{analysis,mod}.rs`, `types/src/stinger.rs` | clip layout detection, matte analysis, cut-point planning | **Port** | T50 analysis | ST08 |
| `strom/backend/src/gst/pipeline/effects/stinger.rs` | frame-accurate stinger take programming | **Port** | T50 playback | ST09 |
| `strom/backend/src/blocks/builtin/ndi.rs` | `ndisrc`/`ndisrcdemux`/`ndisinkcombiner`/`ndisink`, reconnect, modes | **Recipe** | T40 | ST10 |
| `strom/backend/src/blocks/builtin/decklink.rs` | DeckLink fill+key, audio-only quirk, genlock, interlace | **Recipe** | T52 | ST11 |
| `strom/backend/src/blocks/builtin/{srt_sink,srt_uri_check,mpegtssrt_input,rtmp}.rs` | SRT caller/listener, reconnect, leaky queue, URI checks | **Recipe** | T26 | ST12 |
| `strom/backend/src/blocks/builtin/whep` | `whepserversink` WHEP output | **Spike** | T30 | ST13 |
| `strom/backend/src/blocks/builtin/html_input.rs` | CEF isolated context, strict network, profile handling | **Reference** | S2 | ST14 |
| `strom/install.sh`, CI/MSI/Docker workflows | install and preflight experience | **Recipe** | T57 | ST15 |
| `strom/backend/src/api/gst_launch.rs` | 1,475-line gst-launch import/export | **Don't port** | debug export only | ST16 |
| `strom/backend/src/blocks`, `api`, `state`, `frontend` | block framework, REST/WS, storage, egui UI | **Don't take** | — | — |
| `open-live`, `open-live-studio` | orchestration, CouchDB, React operator UI | **Concepts only** | — | — |

## 3. Tasks

### Overview and order

| Task | What | Feeds | Depends | Size | Form |
| --- | --- | --- | --- | --- | --- |
| ST01 | Link `strom-dsp` into `gst-host` | T04, T10 | — | M | dependency |
| ST02 | Audio contract and pure helpers | T21, T28, T43 | — | M | spec + JS |
| ST03 | Master chain and loudness meter | T28 | ST01, ST02, T21, T28 | M | graph + engine |
| ST04 | Per-layer channel strip | T43 | ST03 | M | graph |
| ST05 | `audio` panel | T43 | ST03, ST04 | M | UI |
| ST06 | Wipe and push/slide as `glshader` passes **[hard]** | T34 | T17, T34 | L | port |
| ST07 | Master FX pass (optional) | T34 | ST06 | M | port |
| ST08 | Stinger analysis and planning | T50 | T04 | M | port |
| ST09 | Stinger playback **[hard]** | T50 | ST08, T24 | L | port |
| ST10 | NDI in/out | T40 | T25, T26 | M | recipe |
| ST11 | DeckLink in/out | T52 | T25, T26 | M | recipe |
| ST12 | SRT/RTMP hardening | T26 | T26 | M | recipe |
| ST13 | WHEP sink spike | T30 | T30, S6 | S | spike |
| ST14 | CEF isolation audit (optional) | S2 | S2 | S | reference |
| ST15 | Install and runtime preflight | T57 | T04 | S | recipe |
| ST16 | gst-launch export (optional) | developer tool | T11 | S | port |

**Recommended sequence:** ST01 + ST02 now (before T21), then ST03 + ST04 with T28, ST06 with T34, ST08
before T50, ST10–ST12 with the I/O tasks, ST13 before T30, ST15 with T57. ST05, ST07, ST09, ST14 and
ST16 are capacity-dependent.

### Milestone A: audio (with T21, T28 and T43)

#### ST01: Link `strom-dsp` into `gst-host`

- **Why:** the playout audio path today is `volume` plus `audiomixer`. A production master limiter,
  loudness meter and per-layer strip are weeks of DSP work that `strom-dsp` already ships, tested, under
  a compatible license.
- **Read first:**
  - `ext/gst/engine/Cargo.toml`, `src/main.rs:80–95` (static plugin registration), `src/probe.rs`
    (`ELEMENTS`), `ext/gst/install.mjs`, `ext/gst/README.md`;
  - `strom-dsp/crates/gst-plugin-stromdsp/src/lib.rs` (`plugin_register_static`, the element list);
  - `strom-dsp/docs/elements/README.md` (formats, latency, conventions);
  - `strom-dsp/LICENSE-MIT`, `LICENSE-APACHE`.
- **Do:**
  1. Add a pinned git dependency in `ext/gst/engine/Cargo.toml`:
     ```toml
     gst-plugin-stromdsp = { git = "https://github.com/Eyevinn/strom-dsp", rev = "3309b00f360a4094b7bc9aae48c229e74febfe81" }
     ```
     Add `strom-dsp` at the same revision only if the engine needs the library directly (the plugin
     already pulls it). Do not depend on a branch.
  2. In `main.rs`, call `gststromdsp::plugin_register_static()` after `gst::init()` and next to the
     existing `gstrsinter`, `gstlivesync` and `gstfallbackswitch` registrations. A failure is fatal at
     startup, like the other plugins.
  3. Add the twelve factories to `probe.rs` `ELEMENTS`: `stromdsp-gate`, `-compressor`, `-equalizer`,
     `-limiter`, `-ducker`, `-deesser`, `-delay`, `-stereo`, `-cleanup`, `-declipper`, `-meter`,
     `-broadcastprocessor`. `gst.status.elements` must show all twelve.
  4. Declare `rust-version = "1.92"` in `ext/gst/engine/Cargo.toml` (the plugin needs it; the library
     alone needs 1.89). Make `install.mjs` fail early with the required version when `rustc` is older.
  5. Add `ext/gst/THIRD_PARTY.md` with the upstream URL, the pinned revision, the license
     (`MIT OR Apache-2.0`), the copyright line, and the list of linked elements. Put the two license
     texts in `ext/gst/third_party/strom-dsp/`.
  6. Add a Rust test that initialises GStreamer, registers the plugin, and asserts
     `gst::ElementFactory::find("stromdsp-meter").is_some()`.
  7. Record the release binary size delta and the build time in `ext/gst/README.md`.
- **Acceptance:**
  - `cargo fmt --check && cargo clippy -- -D warnings && cargo test` pass in `ext/gst/engine`.
  - `cargo tree -i gstreamer` shows one `gstreamer v0.25.x` (feature unification picks `v1_24`; the
    plugin's `v1_22` is a subset).
  - `node ext/gst/install.mjs` produces the binary.
  - In a scratch hub, `config.ext.gst = { "enabled": true }` gives `ext.gst` `running` and
    `gst.status.elements` true for all twelve factories.
  - The engine starts with no `GST_PLUGIN_PATH` and no dynamic plugin install.
- **Don't:** vendor a fork, add a runtime plugin path, enable the `rtsan`/`gungraun` features, or add
  Strom's block/type crates.

#### ST02: Audio contract and pure helpers (amends T28/T43)

- **Why:** T28's "audio basics" and T43's panel are the right place for DSP, but the graph shape and the
  keys must be settled before T21 builds `graphs.js`. Adding a channel strip later means reworking every
  graph and every cue.
- **Read first:**
  - `PLAYOUT.md` §2.5 (layer `volume`, `master`, the `meter` event), `ext/playout/manifest.json:626`
    (`volume`), `:815` (`master`), `:1948` (`meter`);
  - `strom-dsp/docs/elements/{gate,compressor,equalizer,meter,broadcastprocessor}.md` (property names,
    ranges and units);
  - `strom/docs/AUDIO_MIXER_OPERATOR_GUIDE.md` (strip order, pre/post-fader taps, PFL/AFL);
  - `public/media-channel.js` and `ext/media/test/media-channel.test.mjs` (the pure-helper style).
- **Do:**
  1. Amend `PLAYOUT.md` §2.5 with an **audio** subsection. Keep the existing `volume` and `master`
     semantics and add these keys per channel `c` and layer `n`:
     - `playout.<c>.layer.<n>.gate` = `{ enabled, mode, openThreshold, closeThreshold, attack, hold,
       release, reduction, ratio }` (dB, ms; `mode` is `gate` or `expander`; default `enabled: false`).
     - `playout.<c>.layer.<n>.comp` = `{ enabled, threshold, ratio, attack, release, makeupGain, knee }`.
       `threshold` and `makeupGain` are **dB in KV**; the graph builder converts them to the element's
       linear amplitude/multiplier. Default `enabled: false`.
     - `playout.<c>.layer.<n>.eq` = `{ enabled, bands: [{ enabled, type, frequency, gain, q }] }`, four
       bands in v1. `type` is one of `off`, `lowPass`, `highPass`, `bandPass`, `bandPassPeak`, `notch`,
       `allPass`, `peaking`, `lowShelf`, `highShelf`. Default flat and disabled.
     - `playout.<c>.masterProcessor` = `{ enabled, preset, inputGain }`. `preset` is `ebu-r128`,
       `atsc-a85`, `streaming` or `speech`; default `enabled: false`. `latencyMode` and `num-bands` are
       fixed by the graph builder in v1 (`standard`, 4), not exposed.
     - `playout.<c>.loudness` is a **bus stream**, not KV: `playout.<c>.loudness` carries JSON at 2 Hz
       (see ST03). Add it to the manifest's `events` with a `subject` and a `data` object.
  2. Define the meter tap points in the same subsection:
     - layer meter: post-fader, pre-mix (what the layer contributes);
     - master meter: post-processor, pre-output (what leaves the channel);
     - `playout.<c>.meter` stays one frame of four bytes per element (`peakL`, `peakR`, `rmsL`, `rmsR`)
       in layer order plus master, at 25 Hz. Do not change the frame format.
  3. Write `ext/playout/audio.js` (pure ESM): `dbToLinear`, `linearToDb`, `clampDb`, `dbByte`,
     `METER_FLOOR_DB`, `parseMeterFrame`, neutral defaults for the three strip records and the master
     processor, and the dB→element-property mapping. No DOM, no NATS.
  4. Add `ext/playout/test/playout-audio.test.mjs`: round trips, `-Infinity`/floor handling, frame parsing, neutral
     records, and the compressor's dB→linear conversion.
  5. Add the schemas to `ext/playout/manifest.json` with `titleKey`/`descriptionKey`, and both locale
     files.
- **Acceptance:**
  - `node --check ext/playout/audio.js`; `npm test` is green.
  - Every JSON file parses; a channel with all four records validates against the manifest schemas.
  - `PLAYOUT.md` §2.5 lists every key, unit, default and tap point; a reader can build the graph from
    the text alone.
  - `ext/playout/locales/en.json` and `sk.json` both have every new title.
- **Don't:** implement graphs or engine changes (ST03/ST04), change the existing `volume`/`master`
  meaning, or add aux/group buses. Those are a later console, not T43 v1.

#### ST03: Master chain and loudness meter (amends T28)

- **Why:** a master limiter and a real loudness meter are the two things an operator cannot do without
  on a live output. They are also the lowest-risk use of `strom-dsp`: one insert on the master bus.
- **Read first:**
  - `ext/playout/server/graphs.js` (T21; if it does not exist yet, this task lands after T21),
    `ext/playout/server/interface.js`, `ext/playout/manifest.json` (`master`, `meter`);
  - `ext/gst/engine/src/streams.rs` (`Meter`, `level_db`, `pack_frame`), `src/reconcile.rs` (the graph
    bus watch around `level`), `src/graph.rs` (`GraphElement`, `MeterSpec`);
  - `strom-dsp/docs/elements/broadcastprocessor.md` (presets, `enabled`, `latency-mode`),
    `docs/elements/meter.md` (the `stromdsp-meter` message fields).
- **Do:**
  1. In the channel graph's master audio branch, after the master `volume` and before the output tee:
     ```
     audioconvert ! audioresample
       ! audio/x-raw,format=F32LE,layout=interleaved
       ! stromdsp-broadcastprocessor name=master-fx enabled=<masterProcessor.enabled>
           preset=<masterProcessor.preset> input-gain=<masterProcessor.inputGain>
           latency-mode=standard meter-interval=0
       ! stromdsp-meter name=master-meter interval=500 true-peak=true
       ! level name=master-level
       ! audioconvert
     ```
     Keep the processor in the chain even when disabled so the graph does not rebuild on a toggle.
     Verify it is unity when disabled; if it is not bit-transparent, remove it when disabled and accept
     the rebuild (record the decision).
  2. Amend `PLAYOUT.md` §2.3 (GraphSpec) and extend the engine with a loudness analyzer:
     `GraphElement.loudness: Option<LoudnessSpec>` where `LoudnessSpec = { subject, element, interval }`.
     In `streams.rs`, parse the `stromdsp-meter` element message and publish JSON on `subject` at the
     element's interval. In `reconcile.rs`, dispatch bus messages by structure name (`level` and
     `stromdsp-meter`). The engine sets the `level` interval through `configure_meter`; the snippet above
     leaves it out on purpose.
  3. Publish this shape on `playout.<c>.loudness` (camelCase, hub time in ms):
     ```json
     {
       "momentary": -23.1, "shortTerm": -23.0, "integrated": -23.2,
       "range": 4.1, "truePeak": -1.2, "samplePeak": -1.0,
       "rms": [-20.1, -20.2], "correlation": 0.98, "channels": 2, "time": 1730000000000
     }
     ```
     Silence is `-200` from the element; map it to the same value, never `NaN`.
  4. Measure the processor's latency (`standard` is 5.60 ms at 48 kHz; `low` is 2.77 ms). Add the
     constant to `ext/playout/README.md` and to the graph builder's comments. The budget is one frame at
     the channel rate (20 ms at 50p, 40 ms at 25p); if a future strip pushes past it, compensate with a
     video delay or an audio `stromdsp-delay`, not by ignoring it.
  5. Add the DSP factories to the engine's `probe.rs` list if ST01 has not already done it.
- **Acceptance:**
  - A 60 s EBU R128 test signal through the chain reads integrated loudness within ±1 LU of the
    reference; true peak is reported and ≤ the configured ceiling.
  - A +6 dB step at the input is limited to ≤ −1 dBTP; no sample exceeds 0 dBFS.
  - `playout.<c>.loudness` updates at 2 Hz with the fields above; `playout.<c>.meter` still carries the
    four-byte-per-element frame and its length is unchanged.
  - The processor's latency query reports ≤ 6 ms; a manual clapper test is within one frame at 50p.
  - `cargo test` in `ext/gst/engine` and `npm test` are green.
- **Don't:** put loudness in KV, replace the existing `level` meter, add per-layer DSP here, or expose
  `latency-mode`/`num-bands` to operators in v1.

#### ST04: Per-layer channel strip (amends T43)

- **Why:** once the master is protected, the next useful step is a gate, compressor and EQ on the layers
  that need them (a noisy camera, a quiet lav, a room). This is the channel strip from Strom's audio
  mixer, not a full console.
- **Read first:**
  - `ext/playout/server/graphs.js` (the per-layer audio branch), `ext/playout/audio.js` (ST02);
  - `strom-dsp/docs/elements/{gate,compressor,equalizer}.md` (exact property names and units);
  - `strom/docs/AUDIO_MIXER_OPERATOR_GUIDE.md` (strip order and tap points).
- **Do:**
  1. In every layer audio branch that has audio, insert the strip before the layer `volume`:
     ```
     audioconvert ! audio/x-raw,format=F32LE,layout=interleaved
       ! stromdsp-gate name=gate enabled=<...> mode=<...> open-threshold=<...> ...
       ! stromdsp-compressor name=comp enabled=<...> threshold=<linear> ratio=<...> ...
       ! stromdsp-equalizer name=eq enabled=<...> num-bands=4 band0-... ...
       ! volume name=volume volume=<linear>
       ! audioconvert
     ```
     Order is gate → compressor → EQ → fader, as in a console strip. Map the KV dB values to the
     element's linear properties (`comp threshold`, `comp makeup-gain`).
  2. Apply the neutral defaults from ST02: all three `enabled: false`, EQ flat. Adding the elements must
     not change an existing show's sound.
  3. `num-bands` is READY-only: set it to 4 at build time and do not change it while playing. Changing
     the EQ band count is a graph rebuild; do not offer it in v1.
  4. Verify the disabled chain is bit-transparent with a null test. If an element is not transparent when
     disabled, use a bypass path (a `valve` or a graph rebuild) and document which one.
  5. Add a CPU measurement: eight stereo layers at 48 kHz with the strip enabled, on the test machine.
- **Acceptance:**
  - Null test: with all three disabled, output is bit-identical to the input (or the difference is
    below −120 dBFS; state which).
  - A live gate/compressor/EQ change on a 1 kHz tone produces no click (no sample step above the test
    threshold; state the threshold).
  - A −12 dBFS tone through a −18 dBFS compressor shows the expected gain reduction within ±1 dB.
  - Eight layers at 48 kHz stay under 5 % of one core on the test machine.
  - `npm test` is green.
- **Don't:** add aux/group buses, pan, HPF, PFL/AFL or per-band dynamic EQ. Those are a later console
  (T43+), not this task.

#### ST05: `audio` panel (expands T43)

- **Why:** T43 is an outline. The DSP is only useful if an operator can see and change it during a show
  without opening the KV Browser.
- **Read first:**
  - `ext/playout/manifest.json` (panels, schemas), `ext/dmx/panels/faders.js` (fader/meter layout),
    `ext/ograf/panels/sources.js` (channel picker, header), `public/table.js`,
    `public/schema-form.js`, `public/ui-kit.js` (`<sc-fader>`, `<sc-meter>`);
  - `AGENTS.md` "Visual language", "Live-state vocabulary", "Header API";
  - `strom/docs/AUDIO_MIXER_OPERATOR_GUIDE.md` for the information hierarchy (master first, then
    layers).
- **Do:**
  1. Add `ext/playout/panels/audio.js` with a `channelPicker` in the header and a master strip at the
     top: fader (`master`), meter (`playout.<c>.meter` last four bytes), LUFS/true-peak readout
     (`playout.<c>.loudness`), processor enable and preset select (`masterProcessor`).
  2. One row per layer, sorted by z-order descending: name, fader (`layer.<n>.volume`), meter, and an
     expandable strip with schema forms for `gate`, `comp` and `eq`. Show gain reduction if the element
     exposes it; otherwise show only the controls.
  3. Use the existing `ctx.kv` scoped watches and `ctx.bus` for the meter/loudness streams; release both
     on unmount. Do not mirror state in the panel.
  4. Keep the header order: channel select, readouts, processor toggle, then utilities. No setup chrome
     in the body.
  5. Locales for every string.
- **Acceptance:**
  - A headless Chrome test (pattern: `ext/rundown/test/rundown-panels.test.mjs`) with zero console errors.
  - Moving the master fader writes `playout.<c>.master`; enabling the processor writes
    `masterProcessor.enabled`; a gate/comp/EQ form write changes the right record.
  - The meters move with a generated tone and the loudness readout updates.
  - Every control is keyboard reachable; destructive controls are held.
- **Don't:** build a full console (aux/group sends, PFL/AFL) or a second mixer extension. T43 v1 is
  master + per-layer strip.

### Milestone B: vision (with T34 and T50)

#### ST06: Wipe and push/slide as `glshader` passes (amends T34) [hard]

- **Why:** T34 requires SMPTE wipes, push and slide. Strom already has 19 wipe kinds in GLSL (15 shader files; the four linear directions share one) and a pure transition planner. Porting the GLSL is much cheaper than inventing every pattern. The mixer is `glvideomixer` (GSTREAMER.md A11), so the GLSL runs as a `glshader` pass; no compositor of ours is needed.
- **Read first:**
  - `strom/backend/src/gst/shaders/mod.rs` (`WipeKind`, `compose_wipe`, the `LIB` helpers) and `strom/backend/src/gst/shaders/glsl/wipe_*.glsl`;
  - `strom/backend/src/gst/transitions/plan.rs` (pad actions and morph);
  - `GSTREAMER.md` §2.4 (the transition table) and T34 (the required SMPTE patterns);
  - the licensing rules at the top of this document.
- **Do:**
  1. Port the wipe GLSL to one `glshader` fragment shader on side `b` that writes the wipe mask into `b`'s alpha (§2.4). The §2.4 properties are its inputs: `wipe-pattern`, `wipe-softness`, `wipe-border`, `wipe-border-color`, and `transition-reverse` applied to the progress. The progress is a uniform the engine sets each frame. `p = 0` shows `a`; `p = 1` shows `b`. A border is a line at the mask edge, not a second mask.
  2. Port the patterns in this order: linear (4 directions), barn doors, blinds, checker, clock, iris, luma; then the rest (melt, noise, heart, star, pinwheel, crosshatch, hex, warp). Map the T34 SMPTE patterns 1–8 and 21–24 to these masks; write the mapping table in `ext/gst/README.md`. If a required SMPTE pattern has no close mask, implement it from the SMPTE definition and say so.
  3. `push` and `slide` move both sides' `xpos` and `ypos` with GstController (§2.4): `slide` moves `b` over a still `a`; `push` moves both. No second compositor.
  4. Playout maps `transition.style` and `transition.wipe` to these properties (T34's mapping).
  5. Record each port in `ext/gst/THIRD_PARTY.md`: source path, commit, and the license header kept in the file.
  6. Add reference-frame tests: each pattern at `p = 0`, `0.5` and `1`, on the Mac's GPU, against a CPU reference within ±2/255.
- **Acceptance:**
  - `p = 0` is pixel-equal to `a` and `p = 1` to `b`, for every pattern.
  - The mask is monotonic in `p` (no pixel goes back and forth).
  - T34's SMPTE patterns 1–8 and 21–24 are present; the mapping table is in `ext/gst/README.md`.
  - The T17 tests and the S1 measurements do not regress.
- **Don't:** port `look_*` or `master_*` here (ST07), or add a second rendering path.

#### ST07: Master FX pass (optional, after T34)

- **Why:** Strom's master FX (glitch, flash, whip, punch, pixelate, zoom blur, spin, roll, negative,
  ripple) are a differentiator for a live show. They are not required by T34; treat them as a follow-up.
- **Read first:**
  - `strom/backend/src/gst/shaders/mod.rs` (`MasterFxKind`, `MasterBase`, timing),
    `src/gst/shaders/glsl/master_*.glsl`;
  - the mixer's output and the `glshader` pass builder (T17, §2.4).
- **Do:**
  1. Add a post-mix `glshader` pass with `master-fx` (enum) and `master-fx-progress`
     (0…1). When `master-fx = none`, the pass is a no-op and the output is unchanged.
  2. Port the eleven FX from Strom's GLSL (`master_*.glsl`, ten files; whip left/right share one), keeping Strom's timing
     envelopes (`DelayedCut` vs `Fade`) and the underlying base transition. Port the math, not the
     `glshader` plumbing.
  3. Add playout transition styles for the FX that make sense on a layer; keep the rest engine-only.
  4. Reference-frame tests per FX; measure 1080p50 with eight layers on the test GPU.
- **Acceptance:**
  - `master-fx = none` is pixel-identical to the current output.
  - Each FX has a reference frame at `p = 0.5`; the software and hardware results match within ±2/255.
  - No frame drop at 1080p50 with eight layers on the test GPU; record the numbers.
- **Don't:** block T34, add a second mixer, or port the 15 `look_*` effects in this task.

#### ST08: Stinger analysis and planning (amends T50)

- **Why:** T50 needs to know a clip's shape, alpha, matte movement and cut point before it can play it
  frame-accurately. Strom's analysis and `plan_clip` are mostly pure logic and map directly.
- **Read first:**
  - `strom/backend/src/stinger/analysis.rs` (sampling, timeout, cache),
    `strom/backend/src/stinger/mod.rs` (`detect_layout`, `plan_clip`), `strom/types/src/stinger.rs`
    (`StingerClipInfo`, `StingerLayout`, `StingerVariant`);
  - `ext/gst/engine/src/graph.rs` (decode graphs), `src/probe.rs`, `src/kv.rs` (request/reply style);
  - `PLAYOUT.md` T50.
- **Do:**
  1. Add `ext/gst/engine/src/stinger/` with the pure parts first: `detect_layout(width, height,
     has_alpha, looks_grey)` and `plan_clip(settings, info, matte_supported, fallback_duration)`,
     ported from Strom with tests for 16:9, 4:3, 9:16, side-by-side and stacked clips.
  2. Add the analysis: decode the file with `uridecodebin3`, convert to RGBA, sample every 8 px,
     compute alpha coverage and matte movement, and return `StingerClipInfo` (width, height, frame rate,
     frames, duration, alpha, layout, cover peak, matte start/mid/end, analysis time). Time out at 60 s.
     Cache by path + mtime; never analyze on the streaming path.
  3. Expose a NATS request on `gst.stinger.analyze` with `{ file }` (a path under
     `STUDIO_FILES_DIR`; reject traversal) and the info as the reply. Use the same service style as
     `gst.webrtc.offer`.
  4. Playout calls it when a stinger file is selected and stores the result in memory (or a read-only
     `playout.<c>.stingerInfo`, if T50 needs it across a restart).
- **Acceptance:**
  - Four generated clips (classic with alpha, side-by-side matte, stacked matte, mask-only) detect the
    right layout and cut point within ±1 frame.
  - A 60 s clip analyzes within the timeout; a corrupt file returns a service error, not a crash.
  - Analysis runs off the streaming path: a live graph's frame timing is unchanged during an analysis.
  - `cargo test` is green.
- **Don't:** implement playback (ST09), analyze on the graph's bus thread, or add a file-watching
  analyzer that runs on every media folder change.

#### ST09: Stinger playback (amends T50) [hard]

- **Why:** analysis is only useful if a take can play the clip and cut beneath it at the right frame.
  Strom's take engine shows the shape; our engine already has A/B sides and hub-clock tweens.
- **Read first:**
  - `strom/backend/src/gst/pipeline/effects/stinger.rs` (classic vs matte, cut point, completion);
  - `ext/gst/engine/src/tween.rs` (`startedAt` scheduling), the mixer's A/B sides (§2.4:
    `transition-position`), `ext/playout/server/interface.js` (layer/producer model);
  - `PLAYOUT.md` T50, T24.
- **Do:**
  1. Add `playout.<c>.stinger` = `{ file, layout, cutPoint, mix, beneath }` and the command
     `command.playout.stinger` with `{ channel }`. A stinger is a compound take, so it is a command, not
     a transition style; the record holds the clip and its settings.
  2. Decode the clip to RGBA with alpha preserved (a codec without alpha is classic/mask-only) and play
     it on a top layer. Schedule the cut beneath it with a `transition-position` tween whose `startedAt`
     is the clip's first frame plus the analyzed cut point. Use the hub clock; do not sleep in the
     backend.
  3. Classic: the graphic comes up on the first frame, the program cuts or mixes at the cut point, the
     graphic goes down after the last frame. Matte: the clip's alpha reveals the incoming source; the
     outgoing source stays beneath until the matte says otherwise.
  4. Completion: clear the stinger layer, leave the new source on program, and emit
     `event.playout.stinger` with the result (or a command reply). A missing clip is an error event, not
     a black frame.
  5. Add a workflow test with a generated classic clip and a generated matte clip.
- **Acceptance:**
  - Classic: the cut lands within one frame of the analyzed point; no black frame; the clip's audio (if
    any) is on program.
  - Matte: the incoming source is revealed by the matte; the outgoing source is never shown through an
    opaque matte.
  - Stop/clear returns to the previous source and clears the stinger layer.
  - The workflow test passes at 50p.
- **Don't:** build a stinger library UI, support multiple simultaneous stingers per channel, or require
  a clip to be re-analyzed on every take.

### Milestone C: I/O and delivery (with T26, T30, T40, T52)

#### ST10: NDI in/out (expands T40)

- **Why:** NDI is the default LAN video transport in many churches and small studios. Strom's block has
  already solved the element graph, audio/video modes and reconnect behavior.
- **Read first:**
  - `strom/backend/src/blocks/builtin/ndi.rs` (`ndisrc`, `ndisrcdemux`, `ndisinkcombiner`,
    `ndisink`, bandwidth modes, timeouts);
  - `ext/playout/manifest.json` (input/output kinds), `ext/gst/engine/src/probe.rs`;
  - `PLAYOUT.md` T40.
- **Do:**
  1. Add `ndisrc`, `ndisrcdemux`, `ndisinkcombiner`, `ndisink` to the engine's probe list.
  2. Add playout input kind `ndi` = `{ name | url, bandwidth, audio }` and output kind `ndi` =
     `{ name, audio }`. Build the graph with `ndisrc ! ndisrcdemux` for input and
     `ndisinkcombiner ! ndisink` for output, following Strom's property mapping.
  3. Detect the NDI runtime at graph build (`ElementFactory::find("ndisrc")`); if missing, set the
     input/output status to `unavailable` and emit `event.playout.error` with code `ndi-runtime` and an
     actionable message. Never crash the engine.
  4. Reconnect on error/EOS with backoff; keep the last frame or black until the source returns, as the
     other inputs do.
  5. Document the NDI SDK/runtime requirement and the platform notes in `ext/playout/README.md`.
- **Acceptance:**
  - On a machine with the NDI runtime, a loopback NDI source can be selected by name/URL and plays; an
    NDI output is visible to another NDI receiver. If the plugin exposes a device provider, it also
    appears in `gst.devices`.
  - Without the runtime, the input/output is `unavailable` with the event, and the rest of the channel
    keeps running.
  - Reconnect after killing the source; latency stays under 100 ms on the LAN.
  - Hardware/runtime-gated test is skipped with a clear message when unavailable.
- **Don't:** bundle the NDI SDK, make NDI a hard dependency, or add a separate discovery service beyond
  `gst.devices` and the input's name/URL.

#### ST11: DeckLink in/out (expands T52)

- **Why:** DeckLink is the facility I/O path. Strom's block documents the quirks that cost days,
  especially the audio-only case.
- **Read first:**
  - `strom/backend/src/blocks/builtin/decklink.rs` (always create `decklinkvideosrc`/`sink`; audio
    source/sink on the same device; mode and interlace handling; fill+key);
  - `ext/playout/manifest.json` (input/output kinds), `ext/gst/engine/src/probe.rs`;
  - `PLAYOUT.md` T52.
- **Do:**
  1. Add the four DeckLink factories to the engine's probe list.
  2. Add input kind `decklink` = `{ device, mode, audio, video }` and output kind `decklink` =
     `{ device, mode, keyer, genlock, audioChannels }`.
  3. Always create `decklinkvideosrc`/`decklinkvideosink`, even for audio-only, and attach
     `decklinkaudiosrc`/`decklinkaudiosink` to the same device. Copy Strom's mode/interlace mapping and
     its fill+key (`keyer-mode`) handling.
  4. Report the device and mode in the input/output status; a missing device is `unavailable` with an
     event, not a crash.
  5. Document the platform/driver requirement and the hardware-gated test.
- **Acceptance:**
  - On hardware, an input plays with audio and video; an output is visible on the SDI monitor; fill+key
    works with a keyer; 8/16 audio channels are negotiated.
  - Audio-only input works (the video source is still created).
  - Without hardware, the test is skipped with a clear message and the extension still starts.
- **Don't:** emulate DeckLink, add a driver, or make it a hard dependency.

#### ST12: SRT/RTMP hardening (amends T26)

- **Why:** T26's first version will work on a clean LAN. Strom's SRT blocks carry the reconnect,
  latency and queue fixes that make it survive a real network.
- **Read first:**
  - `strom/backend/src/blocks/builtin/srt_sink.rs` (caller/listener, leaky queue, reconnect),
    `srt_uri_check.rs` (URI validation), `mpegtssrt_input.rs` (input/reconnect), `rtmp.rs`;
  - `ext/playout/server/graphs.js` (T26 output graph), `ext/playout/manifest.json` (output options).
- **Do:**
  1. Audit the T26 output graph against `srt_sink.rs`: caller/listener/rendezvous, `auto-reconnect`,
     `wait-for-connection`, the leaky queue in front of a calling `srtsink`, `latency`, `passphrase`,
     `pbkeylen`.
  2. Implement the missing options and the URI validation (a `latency` key with no value is an error,
     not a silent default). Invalid options are `event.playout.error` with the address.
  3. Add input-side reconnect with `fallbackswitch`/`livesync`; keep the last frame or black until the
     source returns.
  4. RTMP: reconnect with backoff; test against a local server if available, otherwise skip with a
     message.
  5. Document the options in `ext/playout/README.md`.
- **Acceptance:**
  - Kill the SRT listener and restart it; the output resumes within 5 s without unbounded memory.
  - An invalid URI/option produces an event, not a pipeline crash.
  - A passphrase-protected stream connects with the right passphrase and fails cleanly with the wrong
    one.
  - RTMP is tested against a local server if one is available; otherwise the skip is documented.
- **Don't:** add an SRT relay (that is a deployment concern), change the SRT library, or queue
  unbounded data for a slow connection.

#### ST13: WHEP sink spike (amends T30)

- **Why:** Strom uses `whepserversink` from `gst-plugin-webrtc`; our S6 spike uses a hand-rolled
  `webrtcbin`. It is worth one day to know whether the sink removes code without losing control.
- **Read first:**
  - `strom/backend/src/blocks/builtin/whep/output/whepserversink.rs` (encoding, request pads, ICE,
    cleanup);
  - `ext/gst/README.md` S6 (the hand-rolled path and its numbers), `PLAYOUT.md` T30.
- **Do:**
  1. Build or link `gst-plugin-webrtc` (the Rust plugin, not the `gstreamer-webrtc` bindings already in
     `Cargo.toml`) and confirm `whepserversink`/`whipclientsink` are available.
  2. Spike a WHEP output from a test graph with `whepserversink`, measuring: glass-to-glass latency,
     time to first frame, keyframe on join, viewer cleanup, audio, and whether it can sit behind the
     hub's `/playout/whep` mount.
  3. Compare with the S6 path on the same machine. Record the numbers and a recommendation in
     `ext/gst/README.md`.
  4. If it wins, update T30 and the graph builder; if not, close the spike and keep S6.
- **Acceptance:**
  - A one-day timebox; a decision with numbers, not an opinion.
  - If adopted, the old path is removed (no dead code); if not, no production change.
  - The hub mount still works (no second public HTTP server unless justified).
- **Don't:** rewrite T30 before the spike, add `whepserversink` as a hard dependency without the
  packaging story, or keep both paths indefinitely.

#### ST14: CEF isolation audit (optional, with S2)

- **Why:** Strom's `html_input.rs` has already thought about per-source browser contexts and strict
  network access. S2 covers packaging; this is a small security/robustness audit.
- **Read first:**
  - `strom/backend/src/blocks/builtin/html_input.rs` (`isolated-context`, `context-cache-path`,
    `strict-network`, profile sharing);
  - `ext/gst/README.md` S2 (the CEF build and flags).
- **Do:**
  1. Compare the properties Strom sets with what our S2 build exposes. Add the ones that exist and are
     useful (isolated context per source, persistent profile path, strict network).
  2. Document the behavior: two pages must not share cookies; a strict page cannot reach the hub's
     network.
  3. Add a test with two pages that set a cookie; assert isolation.
- **Acceptance:**
  - Two CEF sources have separate cookies/storage.
  - Strict network blocks a request to a local address while the page still renders.
  - No regression in S2's packaging or performance.
- **Don't:** require a custom gstcefsrc build beyond S2, or make isolation mandatory for every page.

#### ST15: Install and runtime preflight (amends T57)

- **Why:** Strom's installer has solved the "download a binary, install GStreamer, register plugins"
  experience on three platforms. T57 will face the same questions.
- **Read first:**
  - `strom/install.sh` (GStreamer install types, missing-plugin checks, OS branches);
  - `ext/gst/install.mjs`, `ext/gst/README.md` §2.7, `core/release/main.go` (`writePayload`).
- **Do:**
  1. Add a preflight to `ext/gst/install.mjs`: GStreamer version (≥ 1.24), dev headers, `pkg-config`,
     Rust ≥ 1.92, and a list of missing element factories. Print the exact OS command for each missing
     dependency.
  2. Add the same check to the engine's startup status: `gst.status` lists missing elements, and the
     `gst` extension's offline banner names them.
  3. Adopt Strom's install experience in the docs, not its script: macOS (Homebrew), Windows (official
     MSI/Chocolatey), Linux (apt), and the NDI/DeckLink/CEF extras as optional.
  4. Add the preflight to CI's native runners; a missing dependency fails with the same message.
- **Acceptance:**
  - On a fresh macOS/Windows/Linux machine, following the docs gives a green `gst.status`.
  - Missing GStreamer produces an actionable error, not a Rust linker failure or a crash.
  - CI covers the native targets.
- **Don't:** copy `install.sh` wholesale, add Docker as a requirement, or bundle a GStreamer runtime
  before T57 decides to.

#### ST16: gst-launch export (optional developer tool)

- **Why:** Strom's `gst_launch.rs` is a 1,475-line importer/exporter tied to its types. Porting it is not
  worth it, but a one-way export from our `GraphSpec` is a useful debugging aid.
- **Read first:**
  - `strom/backend/src/api/gst_launch.rs` (what a complete importer has to handle);
  - `ext/gst/engine/src/graph.rs` (`GraphSpec`, elements, links, pads).
- **Do:**
  1. Add a read-only request `gst.graph.launch` with `{ graph }` that renders the current `GraphSpec`
     as a `gst-launch-1.0` string: elements with their factories and properties, links by pad. Do not
     put it in KV; it is a debug view, not state.
  2. Do not implement import. If a pasted pipeline is ever needed, use `gst_parse_launch` in a
     throwaway example, not in the state model.
  3. Test that the exported string runs for a simple graph and produces the same factories/links.
- **Acceptance:**
  - A simple graph exports a string that `gst-launch-1.0 -v` runs.
  - The export is deterministic and includes every property that differs from the default.
  - No operator UI depends on it.
- **Don't:** port the 1,475-line parser, make gst-launch a second state model, or accept arbitrary
  pipelines from the network.

## 4. What not to adopt

| Thing | Why not |
| --- | --- |
| **Strom as the engine** | It is an application with its own REST/WS API, storage, UI and recovery model. Running it behind Studio Hub means two control planes, a KV↔REST bridge, duplicate state and a second supervisor. `ext/gst` already has the reconciler, RTSP and WHEP spikes, and the mixer plan (GSTREAMER.md A11). |
| **Strom's block/flow framework** | The block types, registry and flow model are tied to `strom-types` and its store. Our contract is `GraphSpec` + KV; adopting the framework would replace the contract, not extend it. |
| **Strom's egui/WASM UI and Open Live Studio's React UI** | The UI is zero-build vanilla ESM. Porting React or egui violates the build boundary and duplicates the shell. Borrow layout and information-hierarchy ideas only. |
| **Open Live's CouchDB/REST orchestration** | It duplicates NATS/KV with a second source of truth. Studio Hub's state model is the orchestration layer. |
| **Strom auth, MCP, cloud/relay features** | Studio Hub has no auth by design (trusted LAN). Auth, if added, belongs in the whole hub (NATS accounts), not in an extension. |
| **The full gst-launch importer** | 1,475 lines tied to Strom's types, for a developer convenience. Export only (ST16). |
| **NDI SDK bundling** | Licensing and platform weight; require the runtime and report it clearly. |
| **Open Live's OGraf assumptions** | Open Live has no OGraf-aware endpoint; it renders an HTML URL. Studio Hub's OGraf extension (Server API, layers, links, transparent renderer) is ahead. |

## 5. Upstream source map

Use this as a reading list; the paths are relative to the checkouts in §0.

| Area | Files |
| --- | --- |
| Audio elements | `strom-dsp/crates/gst-plugin-stromdsp/src/{lib,gate,compressor,equalizer,limiter,meter,broadcastprocessor}.rs`, `docs/elements/*.md` |
| Audio mixer design | `strom/backend/src/blocks/builtin/mixer/`, `strom/backend/src/blocks/builtin/liveaudiorouter.rs`, `.../audioprocessor.rs`, `.../audiogain.rs`, `strom/docs/AUDIO_MIXER_OPERATOR_GUIDE.md` |
| Wipes and FX | `strom/backend/src/gst/shaders/{mod.rs,glsl/wipe_*.glsl,glsl/master_*.glsl,glsl/look_*.glsl}` |
| Transitions | `strom/backend/src/gst/transitions/{mod,plan,controller}.rs` |
| Stinger | `strom/backend/src/stinger/{mod,analysis}.rs`, `strom/types/src/stinger.rs`, `strom/backend/src/gst/pipeline/effects/stinger.rs` |
| NDI | `strom/backend/src/blocks/builtin/ndi.rs` |
| DeckLink | `strom/backend/src/blocks/builtin/decklink.rs` |
| SRT/RTMP | `strom/backend/src/blocks/builtin/{srt_sink,srt_uri_check,mpegtssrt_input,rtmp}.rs` |
| WHEP | `strom/backend/src/blocks/builtin/whep/` |
| CEF | `strom/backend/src/blocks/builtin/html_input.rs` |
| Installer | `strom/install.sh`, `.github/workflows/` |
| gst-launch | `strom/backend/src/api/gst_launch.rs` |

## 6. Definition of done for the adoption

The assessment pays off when these are true:

1. `gst-host` links `strom-dsp` statically; `gst.status.elements` shows the twelve elements.
2. The master bus has a limiter/processor and a loudness meter; the audio panel shows both.
3. Each layer can have a gate, compressor and EQ, neutral by default.
4. The mixer (`glvideomixer`, GSTREAMER.md A11) has the T34 wipes, push and slide as `glshader` passes; the shader math is ported and tested.
5. A stinger clip can be analyzed and played frame-accurately.
6. NDI and DeckLink are recipes in the playout graph, not hard dependencies.
7. SRT survives a listener restart; WHEP has a measured decision.
8. A fresh machine can install GStreamer and see what is missing.
9. `ext/gst/THIRD_PARTY.md` records the upstream, revision and licenses.

Everything else in Strom is reference material. That is the point: adopt the parts, keep the
architecture.
