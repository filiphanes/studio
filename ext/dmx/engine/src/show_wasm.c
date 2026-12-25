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
#include "dmx_show_internal.h"   /* effects[ei].rows */

#include <stdint.h>
#include <stdlib.h>

static dmx_show_t *g_show;
static dmx_show_engine_t *g_engine;
static uint8_t g_frame[512];
static int g_prog_changed;      /* programmer values wait for the next tick: applied once, however many */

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

void wasm_show_tick(uint32_t delta_us)
{
    if (!g_engine) return;
    if (g_prog_changed) dmx_show_apply_programmer(g_engine);
    g_prog_changed = 0;
    dmx_show_tick(g_engine, delta_us);
}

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
                             uint32_t from, uint32_t thru, uint32_t to,
                             uint32_t sub_from, uint32_t sub_to, uint32_t every)
{ return g_show && dmx_show_group_add_line(g_show, gid, (int)plus, (dmx_sel_target_t)target, from, (int)thru, to) == 0
      && dmx_show_group_line_parts(g_show, gid, (int)sub_from, (int)sub_to, (int)every) == 0; }

/* Resolve a group to its parts (same semantics as the server's compiler). JS
   allocates a uint32 buffer in wasm memory (wasm_alloc), this writes at most
   `cap` pairs of fixture id and subfixture in the group's order and returns the
   count. */
uint32_t wasm_group_parts(uint32_t group_id, uint32_t *out, uint32_t cap)
{ return g_show ? (uint32_t)dmx_show_group_parts(g_show, group_id, (dmx_id_t *)out, (int)cap) : 0; }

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

uint32_t wasm_cue_add_effect(uint32_t cl, float cue_id, uint32_t effect, float level)
{ return g_show ? dmx_show_cue_add_effect(g_show, cl, cue_id, effect, level) == 0 : 0; }

uint32_t wasm_add_effect(uint32_t id, const char *name, float speed, uint32_t tempo, float level)
{ return g_show ? dmx_show_add_effect(g_show, id, name, speed, (int)tempo, level) : 0; }

void wasm_bpm(float bpm)
{
    dmx_show_set_bpm(g_show, bpm);
    if (g_engine) dmx_show_apply_effects(g_engine);
}

/* A field of an effect follows another value (dmx_show_effect_follow); NaN gives it back. */
void wasm_effect_follow(uint32_t eff, const char *field, uint32_t group, uint32_t ct, float value)
{ if (g_show && dmx_show_effect_follow(g_show, eff, field, group, ct, value) > 0) dmx_show_apply_effect(g_engine, eff); }

uint32_t wasm_effect_add_row(uint32_t eff, uint32_t group, uint32_t ct,
                             float offset, uint32_t buddy, uint32_t wings, uint32_t repeat, uint32_t shuffle, uint32_t whole,
                             float rate, float phase, uint32_t dir, float swing,
                             uint32_t curve, float width, float seed,
                             uint32_t color, uint32_t mode, float size, float origin)
{
    if (!g_show) return 0;
    dmx_effect_row_t r = { .group_id = group, .channel_type = ct,
                           .offset = offset, .buddying = (int)buddy, .wings = (int)wings, .repeat = (int)repeat, .shuffle = (int)shuffle, .whole = (int)whole,
                           .rate = rate, .phase = phase, .direction = (dmx_eff_dir_t)dir, .swing = swing,
                           .curve_id = (uint8_t)curve, .width = width, .seed = seed,
                           .color = (dmx_eff_color_t)color, .mode = (dmx_eff_mode_t)mode, .size = size, .origin = origin };
    return dmx_show_effect_add_row(g_show, eff, &r) == 0;
}

uint32_t wasm_effect_set_colors(uint32_t eff, const uint8_t *rgb, uint32_t count, uint32_t framed, uint32_t tones, uint32_t steps, float gamma)
{ return g_show ? dmx_show_effect_set_colors(g_show, eff, rgb, (int)count, (int)framed, (int)tones, (int)steps, gamma) == 0 : 0; }

uint32_t wasm_effect_add_area(uint32_t eff, uint32_t target, uint32_t id, uint32_t columns, uint32_t rows, uint32_t reverse)
{ return g_show ? dmx_show_effect_add_area(g_show, eff, (int)target, id, (int)columns, (int)rows, (int)reverse) == 0 : 0; }

/* ── live controls (apply locally alongside the server op) ─────────── */

void wasm_grand_master(float level) { if (g_engine) dmx_show_grand_master(g_engine, level); }
void wasm_group_master(uint32_t group, float level) { if (g_engine) dmx_show_group_master(g_engine, group, level); }
void wasm_cuelist_go(uint32_t id) { if (g_engine) dmx_show_cuelist_go(g_engine, id); }
void wasm_cuelist_goto(uint32_t id, float cue) { if (g_engine) dmx_show_cuelist_goto(g_engine, id, cue); }
void wasm_cuelist_snap(uint32_t id, float cue) { if (g_engine) dmx_show_cuelist_snap(g_engine, id, cue); }
void wasm_cuelist_off(uint32_t id) { if (g_engine) dmx_show_cuelist_off(g_engine, id); }
void wasm_cuelist_back(uint32_t id) { if (g_engine) dmx_show_cuelist_back(g_engine, id); }
void wasm_cuelist_level(uint32_t id, float level) { if (g_engine) dmx_show_cuelist_level(g_engine, id, level); }
void wasm_effect_level(uint32_t id, float level) { if (g_engine) dmx_show_effect_level(g_engine, id, level); }
void wasm_effect_seek(uint32_t id, double cycles) { if (g_engine) dmx_show_effect_seek(g_engine, id, cycles); }
void wasm_effect_frame(uint32_t id, const uint8_t *colors, uint32_t len) { if (g_engine) dmx_show_effect_frame(g_engine, id, colors, len); }
int wasm_effect_cells(uint32_t id, uint32_t area) { return g_engine ? dmx_show_effect_cells(g_engine, id, (int)area) : -1; }
int wasm_effect_row_look(uint32_t id, uint32_t row, float *form, int points, float *phases, int cap)
{ return g_engine ? dmx_show_effect_row_look(g_engine, id, (int)row, form, points, phases, cap) : -1; }
void wasm_channel_type_default(uint32_t ct, float value)
{ if (g_engine) dmx_show_set_channel_type_default(g_engine, ct, value); }
void wasm_ft_channel_default(uint32_t ft, uint32_t slot, float value)
{ if (g_engine) dmx_show_set_ft_channel_default(g_engine, ft, (int)slot, value); }
void wasm_programmer_set(uint32_t fix, uint32_t sub, uint32_t ct, float value, uint32_t preset)
{ if (g_show) dmx_show_programmer_set(g_show, fix, (int)sub, ct, value, preset);
  g_prog_changed = 1; }
void wasm_programmer_clear(void) { if (g_show) dmx_show_programmer_clear(g_show);
  g_prog_changed = 1; }
void wasm_programmer_release(uint32_t fix, uint32_t sub, uint32_t ct)
{ if (g_show) dmx_show_programmer_release(g_show, fix, (int)sub, ct);
  g_prog_changed = 1; }
