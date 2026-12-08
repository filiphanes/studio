// show_wasm.c — dmx_show compiled to WebAssembly for the browser console
// mirror engine.
//
// The operator console runs a second copy of the show engine in the
// browser (same C code, wasm32) so it can render DMX output and give
// instant UI feedback without streaming wire frames over the socket.
// The JS side:
//   1. wasm_show_create()                      — new show
//   2. wasm_add_*() / wasm_*_set()*() replay   — rebuild the show from the
//      server's manifest JSON (identical structure → identical compiled
//      graph, and identical output, since the engine is deterministic)
//   3. wasm_show_compile()                     — build the DAG
//   4. wasm_show_tick(33333) every 33 ms       — 30 Hz local cadence
//   5. wasm_show_wire(univ)                    — read the 512-byte frame
//      straight out of wasm memory for the DMX canvas
// Live ops are applied to both the server (source of truth) and this
// local engine (instant feedback), so no periodic sync is needed.
//
// Build: webapp/build_wasm.sh (zig, wasm32-wasip1 — same recipe
// as ts/dag/wasm/build.sh).

#include "dmx_show.h"
#include "dmx_show_internal.h"   /* find_speedmaster/effects[ei].rows — bpm persist + rebind */

#include <stdint.h>
#include <stdlib.h>

static dmx_show_t *g_show;
static dmx_show_engine_t *g_engine;
static uint8_t g_frame[512];

void wasm_show_destroy(void);   /* forward (create destroys a prior show) */

/* ── lifecycle ─────────────────────────────────────────────────────── */

void wasm_show_create(void)
{
    wasm_show_destroy();
    g_show = dmx_show_create();
}
void wasm_show_destroy(void)
{
    if (g_engine) { dmx_show_engine_destroy(g_engine); g_engine = 0; }
    if (g_show)   { dmx_show_destroy(g_show); g_show = 0; }
}
int wasm_show_compile(void)
{
    if (!g_show) return 0;
    if (g_engine) { dmx_show_engine_destroy(g_engine); g_engine = 0; }
    g_engine = dmx_show_compile(g_show);
    return g_engine ? 1 : 0;
}

void wasm_show_tick(uint32_t delta_us) { if (g_engine) dmx_show_tick(g_engine, delta_us); }

/* Last error message (e.g. compile failures), for JS-side debugging. */
const char *wasm_show_error(void)
{
    if (g_show && dmx_show_error(g_show)) return dmx_show_error(g_show);
    if (g_engine && dmx_show_engine_error(g_engine)) return dmx_show_engine_error(g_engine);
    return "ok";
}

uint32_t wasm_show_time_us(void) { return g_engine ? (uint32_t)dmx_show_time_us(g_engine) : 0; }
uint32_t wasm_show_num_universes(void) { return g_engine ? dmx_show_num_universes(g_engine) : 0; }
uint32_t wasm_show_program_len(void) { return g_engine ? dmx_show_program_len(g_engine) : 0; }

const uint8_t *wasm_show_wire(uint32_t universe)
{
    if (!g_engine) return 0;
    if (dmx_show_wire_u8(g_engine, (int)universe, g_frame) != 0) return 0;
    return g_frame;
}

/* ── string helpers (JS copies UTF-8 into wasm memory) ─────────────── */

void *wasm_alloc(uint32_t n) { return malloc(n); }
void wasm_free(void *p) { free(p); }

/* ── show structure (replay the server's manifest JSON) ────────────── */

uint32_t wasm_add_family(uint32_t id, const char *name, uint32_t blend, uint32_t react_gm)
{ return g_show ? dmx_show_add_family(g_show, id, name, (dmx_blend_t)blend, (int)react_gm) : 0; }

uint32_t wasm_add_channel_type(uint32_t id, uint32_t family, const char *name,
                               uint32_t blend, uint32_t react_gm, float def)
{ return g_show ? dmx_show_add_channel_type(g_show, id, family, name,
                                            (dmx_blend_t)blend, (int)react_gm, def) : 0; }

uint32_t wasm_add_fixture_type(uint32_t id, const char *name)
{ return g_show ? dmx_show_add_fixture_type(g_show, id, name) : 0; }

uint32_t wasm_ft_add_channel(uint32_t ft, uint32_t ct, uint32_t sub, uint32_t ch,
                             uint32_t res, uint32_t invert, uint32_t killed, float def)
{ return g_show ? (uint32_t)dmx_show_ft_add_channel(g_show, ft, ct, (int)sub, (int)ch,
                                                    (dmx_res_t)res, (int)invert,
                                                    (int)killed, def) : 0; }

uint32_t wasm_add_fixture(uint32_t id, const char *name, uint32_t ft,
                          uint32_t universe, uint32_t address)
{ return g_show ? dmx_show_add_fixture(g_show, id, name, ft, (int)universe, (int)address) : 0; }

uint32_t wasm_add_group(uint32_t id, const char *name)
{ return g_show ? dmx_show_add_group(g_show, id, name) : 0; }

uint32_t wasm_group_add_line(uint32_t gid, uint32_t plus, uint32_t target,
                             uint32_t from, uint32_t thru, uint32_t to)
{ return g_show ? (uint32_t)dmx_show_group_add_line(g_show, gid, (int)plus,
                                                    (dmx_sel_target_t)target, from,
                                                    (int)thru, to) : 0; }

/* Resolve a group to its fixture ids (same semantics as the server's
   compiler). JS allocates a uint32 buffer in wasm memory (wasm_alloc),
   this writes at most `cap` ids in fixture order and returns the count. */
uint32_t wasm_group_fixture_ids(uint32_t group_id, uint32_t *out, uint32_t cap)
{ return g_show ? (uint32_t)dmx_show_group_fixture_ids(g_show, group_id,
                                                       (dmx_id_t *)out, (int)cap) : 0; }

uint32_t wasm_add_cuelist(uint32_t id, const char *name, uint32_t mode,
                          uint32_t tracking, float fade, float off)
{ return g_show ? dmx_show_add_cuelist(g_show, id, name, (dmx_cl_mode_t)mode,
                                       (dmx_track_t)tracking, fade, off) : 0; }

uint32_t wasm_cl_add_cue(uint32_t cl, float cue_id, const char *name,
                         float fade, float delay, float follow)
{ return g_show ? dmx_show_cuelist_add_cue(g_show, cl, cue_id, name, fade, delay, follow) : 0; }

uint32_t wasm_cue_set(uint32_t cl, float cue_id, uint32_t fix, uint32_t sub,
                      uint32_t ct, float value)
{ return g_show ? (uint32_t)dmx_show_cue_set(g_show, cl, cue_id, fix, (int)sub, ct, value) : 0; }

uint32_t wasm_add_effect(uint32_t id, const char *name, float speed, float size)
{ return g_show ? dmx_show_add_effect(g_show, id, name, speed, size) : 0; }

uint32_t wasm_add_speedmaster(uint32_t id, const char *name, float bpm)
{ return g_show ? dmx_show_add_speedmaster(g_show, id, name, bpm) : 0; }

void wasm_speedmaster_bpm(uint32_t id, float bpm)
{
    if (!g_show) return;
    int mi = find_speedmaster(g_show, id);
    if (mi >= 0) g_show->speedmasters[mi].bpm = bpm;
    if (g_engine) dmx_show_speedmaster_bpm(g_engine, id, bpm);
}

void wasm_effect_row_master(uint32_t eff, uint32_t row, uint32_t master)
{
    if (!g_show) return;
    int ei = find_effect(g_show, eff);
    if (ei < 0 || (int)row >= g_show->effects[ei].n_rows) return;
    g_show->effects[ei].rows[row].master_id = master;
    /* rebind live: master bpm/60 when bound+present, else local rate */
    float rate = g_show->effects[ei].rows[row].rate_hz;
    int mi = master > 0 ? find_speedmaster(g_show, master) : -1;
    if (mi >= 0) rate = g_show->speedmasters[mi].bpm * (1.0f / 60.0f);
    if (g_engine) dmx_show_effect_row_rate(g_engine, eff, (int)row, rate);
}

uint32_t wasm_effect_add_row(uint32_t eff, uint32_t group, uint32_t ct, uint32_t curve,
                             float origin, float rate, float size, uint32_t mode,
                             uint32_t dir, uint32_t buddy, uint32_t wings, float offset,
                             float swing, float seed, float width, uint32_t master)
{
    if (!g_show) return 0;
    dmx_effect_row_desc_t rd;
    rd.channel_type_id = ct;
    rd.curve_id        = (uint8_t)curve;
    rd.curve_origin    = origin;
    rd.rate_hz         = rate;
    rd.size            = size;
    rd.mode            = (dmx_eff_mode_t)mode;
    rd.direction       = (dmx_eff_dir_t)dir;
    rd.swing           = swing;
    rd.seed            = seed;
    rd.width           = width;
    rd.master_id       = master;
    return (uint32_t)dmx_show_effect_add_row(g_show, eff, group, &rd,
                                             (int)buddy, (int)wings, offset);
}

/* ── live controls (apply locally alongside the server op) ─────────── */

void wasm_grand_master(float level) { if (g_engine) dmx_show_grand_master(g_engine, level); }
void wasm_group_master(uint32_t group, float level) { if (g_engine) dmx_show_group_master(g_engine, group, level); }
void wasm_cuelist_go(uint32_t id) { if (g_engine) dmx_show_cuelist_go(g_engine, id); }
void wasm_cuelist_goto(uint32_t id, float cue) { if (g_engine) dmx_show_cuelist_goto(g_engine, id, cue); }
void wasm_cuelist_snap(uint32_t id, float cue) { if (g_engine) dmx_show_cuelist_snap(g_engine, id, cue); }
void wasm_cuelist_off(uint32_t id) { if (g_engine) dmx_show_cuelist_off(g_engine, id); }
void wasm_cuelist_back(uint32_t id) { if (g_engine) dmx_show_cuelist_back(g_engine, id); }
void wasm_cuelist_level(uint32_t id, float level) { if (g_engine) dmx_show_cuelist_level(g_engine, id, level); }
void wasm_effect_size(uint32_t id, float size) { if (g_engine) dmx_show_effect_size(g_engine, id, size); }
void wasm_effect_row_rate(uint32_t id, uint32_t row, float rate)
{ if (g_engine) dmx_show_effect_row_rate(g_engine, id, (int)row, rate); }
void wasm_effect_row_origin(uint32_t id, uint32_t row, float origin)
{ if (g_engine) dmx_show_effect_row_origin(g_engine, id, (int)row, origin); }
void wasm_effect_row_size(uint32_t id, uint32_t row, float size)
{ if (g_engine) dmx_show_effect_row_size(g_engine, id, (int)row, size); }
void wasm_effect_row_swing(uint32_t id, uint32_t row, float swing)
{ if (g_engine) dmx_show_effect_row_swing(g_engine, id, (int)row, swing); }
void wasm_effect_row_seed(uint32_t id, uint32_t row, float seed)
{ if (g_engine) dmx_show_effect_row_seed(g_engine, id, (int)row, seed); }
void wasm_effect_row_width(uint32_t id, uint32_t row, float width)
{ if (g_engine) dmx_show_effect_row_width(g_engine, id, (int)row, width); }
void wasm_channel_type_default(uint32_t ct, float value)
{ if (g_engine) dmx_show_set_channel_type_default(g_engine, ct, value); }
void wasm_ft_channel_default(uint32_t ft, uint32_t slot, float value)
{ if (g_engine) dmx_show_set_ft_channel_default(g_engine, ft, (int)slot, value); }
void wasm_programmer_set(uint32_t fix, uint32_t sub, uint32_t ct, float value, uint32_t preset)
{ if (g_show) dmx_show_programmer_set(g_show, fix, (int)sub, ct, value, preset);
  if (g_engine) dmx_show_apply_programmer(g_engine); }
void wasm_programmer_clear(void) { if (g_show) dmx_show_programmer_clear(g_show);
  if (g_engine) dmx_show_apply_programmer(g_engine); }
void wasm_programmer_release(uint32_t fix, uint32_t sub, uint32_t ct)
{ if (g_show) dmx_show_programmer_release(g_show, fix, (int)sub, ct);
  if (g_engine) dmx_show_apply_programmer(g_engine); }
