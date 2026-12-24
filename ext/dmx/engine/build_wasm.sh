#!/usr/bin/env bash
# build_wasm.sh — compile the engine core (src/) to WebAssembly for the browser's mirror, ../lib/show.wasm. Needs
# zig ≥ 0.14, for its wasm32-wasi compiler and libc. Run it after every change of the core, like `make` for dmx-host.
set -euo pipefail
cd "$(dirname "$0")"
command -v zig >/dev/null || { echo "✖ zig is missing: brew install zig, or https://ziglang.org/download" >&2; exit 1; }

WASM_OUT="$(cd ../lib && pwd)/show.wasm"

# Export the full console-mirror API (show_wasm.c uses static g_show/
# g_engine so malloc/free/strings stay inside the module).
ZIG_GLOBAL_CACHE_DIR="${TMPDIR:-/tmp}/zigcache" \
zig cc -O3 -target wasm32-wasi-musl -mexec-model=reactor \
  -ffunction-sections -fdata-sections \
  -std=c99 -Isrc -Isrc/dag -Isrc/common \
  -Wl,--gc-sections -Wl,--no-entry \
  -Wl,--strip-all \
  -Wl,--export=wasm_show_create \
  -Wl,--export=wasm_show_destroy \
  -Wl,--export=wasm_show_compile \
  -Wl,--export=wasm_show_tick \
  -Wl,--export=wasm_show_time_us \
  -Wl,--export=wasm_show_num_universes \
  -Wl,--export=wasm_show_program_len \
  -Wl,--export=wasm_show_error \
  -Wl,--export=wasm_show_wire \
  -Wl,--export=wasm_alloc \
  -Wl,--export=wasm_free \
  -Wl,--export=wasm_add_family \
  -Wl,--export=wasm_add_channel_type \
  -Wl,--export=wasm_add_fixture_type \
  -Wl,--export=wasm_ft_add_channel \
  -Wl,--export=wasm_add_fixture \
  -Wl,--export=wasm_add_group \
  -Wl,--export=wasm_group_add_line \
  -Wl,--export=wasm_group_parts \
  -Wl,--export=wasm_add_cuelist \
  -Wl,--export=wasm_cl_add_cue \
  -Wl,--export=wasm_cue_set \
  -Wl,--export=wasm_cue_add_effect \
  -Wl,--export=wasm_add_effect \
  -Wl,--export=wasm_effect_add_row \
  -Wl,--export=wasm_effect_set_pixels \
  -Wl,--export=wasm_effect_add_area \
  -Wl,--export=wasm_grand_master \
  -Wl,--export=wasm_group_master \
  -Wl,--export=wasm_cuelist_go \
  -Wl,--export=wasm_cuelist_goto \
  -Wl,--export=wasm_cuelist_snap \
  -Wl,--export=wasm_cuelist_off \
  -Wl,--export=wasm_cuelist_back \
  -Wl,--export=wasm_cuelist_level \
  -Wl,--export=wasm_effect_level \
  -Wl,--export=wasm_effect_seek \
  -Wl,--export=wasm_effect_follow \
  -Wl,--export=wasm_effect_pixels \
  -Wl,--export=wasm_effect_cells \
  -Wl,--export=wasm_effect_row_look \
  -Wl,--export=wasm_bpm \
  -Wl,--export=wasm_channel_type_default \
  -Wl,--export=wasm_ft_channel_default \
  -Wl,--export=wasm_programmer_set \
  -Wl,--export=wasm_programmer_clear \
  -Wl,--export=wasm_programmer_release \
  -o "$WASM_OUT.tmp" \
  src/dag/show_wasm.c src/dmx_show.c src/dag/dmxe.c

mv "$WASM_OUT.tmp" "$WASM_OUT"
echo "built $WASM_OUT ($(wc -c < "$WASM_OUT" | tr -d ' ') bytes)"
