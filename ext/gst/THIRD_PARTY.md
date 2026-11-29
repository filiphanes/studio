# Third-party code in `ext/gst`

This file records the upstream code that the Strom work (`STROM.md` §1, `GSTREAMER.md` A11) brings into
the engine: what is linked, copied or ported, with the source, the pinned revision, the license and the
copyright notice. The other statically linked `gst-plugin-*` crates (`inter`, `livesync`,
`fallbackswitch`) and the Rust bindings keep their crates.io licenses from `Cargo.lock`. The license
texts themselves live in [`third_party/`](third_party/), one folder per upstream.

## `strom-dsp` / `gst-plugin-stromdsp`

| | |
| --- | --- |
| Upstream | <https://github.com/Eyevinn/strom-dsp> |
| Pinned revision | `3309b00f360a4094b7bc9aae48c229e74febfe81` (2026-11-10, *Merge pull request #17 from Eyevinn/test/limiter-live-lookahead*) |
| Crates | `gst-plugin-stromdsp` 0.2.4 (the GStreamer plugin) and `strom-dsp` 0.2.4 (the DSP library it pulls in) |
| License | **MIT OR Apache-2.0**, at the choice of the user. The revision carries both `LICENSE-MIT` and `LICENSE-APACHE`; their verbatim copies are [`third_party/strom-dsp/LICENSE-MIT`](third_party/strom-dsp/LICENSE-MIT) and [`third_party/strom-dsp/LICENSE-APACHE`](third_party/strom-dsp/LICENSE-APACHE). |
| Copyright | `Copyright (c) 2026 Eyevinn Technology` (the line in `LICENSE-MIT`); the workspace's `authors` field is `Eyevinn Technology` |
| Notice | the pinned revision has no `NOTICE` file (nothing further to carry beyond the two license texts) |
| Linked as | a **dependency**, statically: `gst-plugin-stromdsp = { git = "https://github.com/Eyevinn/strom-dsp", rev = "3309b00…" }` in [`engine/Cargo.toml`](engine/Cargo.toml), registered by `gststromdsp::plugin_register_static()` in [`engine/src/main.rs`](engine/src/main.rs) after `gst::init()` |

No fork, no patch, no vendored copy, no runtime plugin path: the revision is built from the git
dependency and the elements are registered in-process, like `gstrsinter`, `gstlivesync` and
`gstfallbackswitch`. The `rtsan` and `gungraun` features (bench- and sanitizer-only) are not
enabled, and none of Strom's block, type or server crates are a dependency.

**Licensed elements** (all twelve are in `engine/src/probe.rs`, so `gst.status.elements` reports
them, and every one works on interleaved `F32LE`; the caps conversion happens at the graph edges):

- `stromdsp-gate` — noise gate / downward expander
- `stromdsp-compressor` — feed-forward compressor
- `stromdsp-equalizer` — parametric EQ
- `stromdsp-limiter` — lookahead peak limiter
- `stromdsp-ducker` — sidechain ducker
- `stromdsp-deesser` — sibilance reduction
- `stromdsp-delay` — alignment delay
- `stromdsp-stereo` — balance, width, mono, swap, M/S, polarity
- `stromdsp-cleanup` — DC, rumble and hum removal
- `stromdsp-declipper` — hard-clip repair
- `stromdsp-meter` — loudness, peak, RMS and correlation meter
- `stromdsp-broadcastprocessor` — broadcast processor chain

Note: the plugin's own GStreamer descriptor declares the license string `MIT/X11` (the value
`gst::plugin_define!` is given), while the crate's SPDX metadata and both license files say
`MIT OR Apache-2.0`. The files at the pinned revision are the license of record here.

## Copied or ported routines

### `Eyevinn/strom` stinger analysis and planning (STROM.md ST08)

| | |
| --- | --- |
| Upstream | <https://github.com/Eyevinn/strom> |
| Pinned revision | `b06d0a99bfad93d633a8fe6e653d124cb55a1209` (2026-11-27, *fix(pipeline): run stop drains on graceful shutdown (#1313)*) |
| Source paths | `backend/src/stinger/mod.rs` (`detect_layout`, `plan_clip`, `ClipPlan`), `types/src/stinger.rs` (`StingerLayout`, `StingerVariant`, `StingerBeneath`, `StingerClipSettings`, `StingerClipInfo`) and `backend/src/stinger/analysis.rs` (sampling, timeout, cache, `summarize`, `plateau_middle`, `matte_marks`) |
| Ported into | [`engine/src/stinger/mod.rs`](engine/src/stinger/mod.rs) and [`engine/src/stinger/analysis.rs`](engine/src/stinger/analysis.rs) |
| License | **MIT OR Apache-2.0**, at the choice of the user. The revision carries `LICENSE-MIT` and `LICENSE-APACHE`; their verbatim copies are [`third_party/strom/LICENSE-MIT`](third_party/strom/LICENSE-MIT) and [`third_party/strom/LICENSE-APACHE`](third_party/strom/LICENSE-APACHE). |
| Copyright | `Copyright (c) 2025 Eyevinn Technology` (the line in `LICENSE-MIT`) |
| Notice | the pinned revision has no `NOTICE` file |

These are **ports, not pastes**: the logic is rewritten against the engine's own types and JSON shape
(`StingerClipInfo` with camelCase fields, no `strom-types` dependency). The layout thresholds (16:9, 4:3 and
9:16 at ±4 %, and their doubled and halved shapes), the cut-point rules (a held cover peak's middle, the
matte's half-way crossing, the middle-third fallback), the 8-pixel sampling grid, the 230 opaque threshold,
the 0.02 matte-still threshold and the 60 s timeout follow upstream. Strom's hardware/software decoder
fallback, SRT URI checks, media-player file stamp, streaming-thread priority reset and per-file in-flight
coordination are not ported; the cache here is keyed by path, mtime and length only. Each ported file keeps
the upstream attribution in its module header.

### `Eyevinn/strom` wipe GLSL and timing (STROM.md ST06)

| | |
| --- | --- |
| Upstream | <https://github.com/Eyevinn/strom> |
| Pinned revision | `b06d0a99bfad93d633a8fe6e653d124cb55a1209` (2026-11-27, *fix(pipeline): run stop drains on graceful shutdown (#1313)*) |
| Source paths | `backend/src/gst/shaders/mod.rs` (`PRELUDE`, `LIB`, `TIMING`, `WIPE_DECLS`, `WIPE_MAIN`, the per-kind uniforms and `compose_wipe`), `backend/src/gst/shaders/glsl/wipe_linear.glsl`, `wipe_barn_doors.glsl`, `wipe_blinds.glsl`, `wipe_checker.glsl`, `wipe_clock.glsl`, `wipe_iris.glsl`, `wipe_luma.glsl`, `wipe_melt.glsl`, `wipe_noise.glsl`, `wipe_heart.glsl`, `wipe_star.glsl`, `wipe_pinwheel.glsl`, `wipe_crosshatch.glsl`, `wipe_hex.glsl`, `wipe_warp.glsl` |
| Ported into | [`engine/src/mixer/wipe.glsl`](engine/src/mixer/wipe.glsl) (one shader, pattern selected by `u_pattern`), [`engine/src/mixer/wipe.rs`](engine/src/mixer/wipe.rs) (the uniforms, the CPU reference of every mask, the first-buffer start latch), [`engine/src/holds.rs`](engine/src/holds.rs) (`apply_wipe`) |
| License | **MIT OR Apache-2.0**, at the choice of the user. The revision carries `LICENSE-MIT` and `LICENSE-APACHE`; their verbatim copies are [`third_party/strom/LICENSE-MIT`](third_party/strom/LICENSE-MIT) and [`third_party/strom/LICENSE-APACHE`](third_party/strom/LICENSE-APACHE). |
| Copyright | `Copyright (c) 2025 Eyevinn Technology` (the line in `LICENSE-MIT`) |
| Notice | the pinned revision has no `NOTICE` file |

The port keeps the mask math and its helpers (`luma`, `hash12`, `reveal`, `vnoise`, the heart
bisection), the timing rule (`u_start`/`u_duration` from the buffer PTS, not a per-frame pump) and the
`u_softness`/`u_invert` semantics. It combines the fifteen fragments into one GLES2 fragment with an
`int u_pattern` switch so a style change is a uniform write, writes `u_invert` as reversed progress (the
pass is on the incoming side), and implements SMPTE boxes 3–8 and barn doors 22, 23, 24 from the SMPTE
definition because Strom has no such masks. The src files carry the upstream notice in their headers.

### `Eyevinn/strom` master FX GLSL and timing (STROM.md ST07)

| | |
| --- | --- |
| Upstream | <https://github.com/Eyevinn/strom> |
| Pinned revision | `b06d0a99bfad93d633a8fe6e653d124cb55a1209` (2026-11-27, *fix(pipeline): run stop drains on graceful shutdown (#1313)*) |
| Source paths | `backend/src/gst/shaders/mod.rs` (`PRELUDE`, `LIB`, `TIMING`, `envelope`, `MasterFxKind`, `MasterBase`, the per-kind uniforms), `backend/src/gst/shaders/glsl/master_flash.glsl`, `master_glitch.glsl`, `master_negative.glsl`, `master_pixelate.glsl`, `master_punch.glsl`, `master_ripple.glsl`, `master_roll.glsl`, `master_spin.glsl`, `master_whip.glsl`, `master_zoom_blur.glsl` |
| Ported into | [`engine/src/mixer/master_fx.glsl`](engine/src/mixer/master_fx.glsl) (one fragment, `u_fx` switch), [`engine/src/mixer/master_fx.rs`](engine/src/mixer/master_fx.rs) (the uniforms, the CPU reference, the first-buffer start latch through `mixer::wipe`) |
| License | **MIT OR Apache-2.0**, at the choice of the user. The revision carries `LICENSE-MIT` and `LICENSE-APACHE`; their verbatim copies are [`third_party/strom/LICENSE-MIT`](third_party/strom/LICENSE-MIT) and [`third_party/strom/LICENSE-APACHE`](third_party/strom/LICENSE-APACHE). |
| Copyright | `Copyright (c) 2025 Eyevinn Technology` (the line in `LICENSE-MIT`) |
| Notice | the pinned revision has no `NOTICE` file |

The port keeps the ten bodies, the parabolic envelope (`4·p·(1−p)`), the wide-topped exponents of glitch,
pixelate and punch, the take-relative frame counter and the effects' direction/zoom parameters. It adapts
them to one fragment selected by `u_fx` and to the engine's `uniforms` group (`master-fx*`, ST07) rather
than Strom's per-effect shader swaps and its `strom-types` effect records. A manual group uses
`master-fx-progress`; a timed group animates from the branch's first buffer PTS, like the wipe pass.
`master_roll`, the ten `master_*.glsl` files and the shared timing constants are the only routines copied;
the `look_*` and remaining `master_*` files are not ported.

No other routine from Strom has been copied or ported yet.
