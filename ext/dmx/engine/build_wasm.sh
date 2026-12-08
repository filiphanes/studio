#!/usr/bin/env bash
# build_wasm.sh — compile the dmx_show engine to WebAssembly for the
# browser console mirror (needs zig >= 0.14). Same recipe as
# ts/dag/wasm/build.sh: stage the sources, compile wasm32-wasi-musl with
# --no-entry, export the show API; the .wasm lands next to this script
# and is served by c/dmx_server at /show.wasm.
set -euo pipefail
cd "$(dirname "$0")"

WASM_OUT="$(pwd)/show.wasm"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

ROOT="$(cd .. && pwd)"
C="$ROOT/c"

# Stage the sources; c/dag/dmxe.c is self-contained (no simd core).
mkdir -p "$STAGE/dag" "$STAGE/common"
cp "$C/dag/show_wasm.c"  "$STAGE/"
cp "$C/dag/dmxe.c"       "$STAGE/dag/"
cp "$C/dag/dmxe.h"       "$STAGE/dag/"
cp "$C/common/dmxe_math.h" "$STAGE/common/"
cp "$C/dmx_show.c"       "$STAGE/"
cp "$C/dmx_show.h"       "$STAGE/"
cp "$C/dmx_show_internal.h" "$STAGE/"

# Export the full console-mirror API (show_wasm.c uses static g_show/
# g_engine so malloc/free/strings stay inside the module).
ZIG_GLOBAL_CACHE_DIR="${TMPDIR:-/tmp}/zigcache" \
zig cc -O3 -target wasm32-wasi-musl \
  -ffunction-sections -fdata-sections \
  -I"$STAGE" -I"$STAGE/dag" -I"$STAGE/common" \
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
  -Wl,--export=wasm_group_fixture_ids \
  -Wl,--export=wasm_add_cuelist \
  -Wl,--export=wasm_cl_add_cue \
  -Wl,--export=wasm_cue_set \
  -Wl,--export=wasm_add_effect \
  -Wl,--export=wasm_effect_add_row \
  -Wl,--export=wasm_grand_master \
  -Wl,--export=wasm_group_master \
  -Wl,--export=wasm_cuelist_go \
  -Wl,--export=wasm_cuelist_goto \
  -Wl,--export=wasm_cuelist_snap \
  -Wl,--export=wasm_cuelist_off \
  -Wl,--export=wasm_cuelist_back \
  -Wl,--export=wasm_cuelist_level \
  -Wl,--export=wasm_effect_size \
  -Wl,--export=wasm_effect_row_rate \
  -Wl,--export=wasm_effect_row_origin \
  -Wl,--export=wasm_effect_row_size \
  -Wl,--export=wasm_effect_row_swing \
  -Wl,--export=wasm_effect_row_seed \
  -Wl,--export=wasm_effect_row_width \
  -Wl,--export=wasm_add_speedmaster \
  -Wl,--export=wasm_speedmaster_bpm \
  -Wl,--export=wasm_effect_row_master \
  -Wl,--export=wasm_channel_type_default \
  -Wl,--export=wasm_ft_channel_default \
  -Wl,--export=wasm_programmer_set \
  -Wl,--export=wasm_programmer_clear \
  -Wl,--export=wasm_programmer_release \
  -o "$WASM_OUT" \
  "$STAGE/show_wasm.c" "$STAGE/dmx_show.c" "$STAGE/dag/dmxe.c"

echo "built $WASM_OUT ($(stat -f%z "$WASM_OUT") bytes)"
