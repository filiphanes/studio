#ifndef DMXE_H
#define DMXE_H

/*
 * dmxe — the c/ DAG engine. Declarative node-graph front end + the flat
 * program interpreter it compiles to, in one self-contained module (the
 * former c/simd/ core lives here: op program, curve LUTs, cuelist
 * state). The caller builds a graph of vector nodes over a flat float
 * arena; dmxe_compile() DAG-sorts it by dependency level, fuses
 * contiguous same-op nodes, picks 16/32-bit op packing, and loads the
 * packed program into the embedded core:
 *
 *     dmxe_engine_t *e = dmxe_engine_create(4096, 128);
 *     dmxe_buf_t base = dmxe_buf_alloc(e, 8);
 *     dmxe_buf_t lfo  = dmxe_buf_alloc(e, 8);
 *     dmxe_buf_t dmx  = dmxe_buf_alloc(e, 8);
 *     dmxe_buf_fill(e, base, 0.25f, 8);
 *     dmxe_node_lfo(e, lfo, 8, DMXE_CURVE_SINE, 1.0f, 0.5f, 0.25f);
 *     dmxe_node_add(e, dmx, base, lfo, 8);
 *     dmxe_compile(e);
 *     for (;;) dmxe_tick(e, 22727);          // 44 Hz
 *
 * Memory model: the arena is one 64-byte-aligned float array,
 * bump-allocated with dmxe_buf_alloc(); handles (indices) stay valid
 * forever, but when an alloc would pass capacity the arena GROWS
 * geometrically — raw float* pointers taken from dmxe_buf_ptr() /
 * dmxe_buf_read() are invalidated by any later dmxe_buf_alloc(), so
 * never hold one across an allocation.
 * Scalar node parameters are either immediates baked at build time
 * (dmxe_node_scale_imm, dmxe_node_lerp, ...) or live arena floats
 * re-read every tick (dmxe_node_scale, dmxe_node_smooth) — the latter
 * gives console-style controls (grand master, effect size, smoothing)
 * that change between ticks without recompiling the graph.
 *
 * Threading: node builders / dmxe_compile / dmxe_tick are single-threaded.
 * Cuelist control (dmxe_cuelist_*) follows the c/simd locking discipline
 * and may be issued from the control side while the tick loop runs.
 */

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ── Handles ─────────────────────────────────────────────────────── */

typedef struct dmxe_engine_s dmxe_engine_t;

/* Index of a float vector inside the engine arena. */
typedef uint32_t dmxe_buf_t;

#define DMXE_INVALID_BUF ((dmxe_buf_t)0xFFFFFFFFu)

/* Every buffer handle is aligned to this many floats (32-byte vector
 * alignment); allocators round requests up to it. Shared so callers can
 * size the arena exactly (dmx_show_compile's estimate). */
#define DMXE_BUF_ALIGN      8u

/* Effect waveform forms (todo/06). Ids 0..DMXE_N_CURVES-1 are LUT-backed
 * (1024-entry tables, see dmxe_curve_set / core_init_curves); the rest are
 * PROCEDURAL — sampled per tick from the phase (plus a live seed/width),
 * not from a table, so they stay deterministic and byte-parity across
 * C/TS/wasm (same integer hash both sides).
 *
 *   cosine     0.5 + 0.5*cos(2πt)          (starts high, sine's mirror)
 *   ramp_down  1 - t                        (falling sawtooth)
 *   ease       smootherstep t³(6t²-15t+10)  (S-curve ease-in-out)
 *   bounce     1 - (2t-1)²                  (parabolic ping-pong arc)
 *   random     seeded random steps: 8 levels per cycle from a u32 hash of
 *              (seed, step) — chase-like when the row's phase offset
 *              spreads fixtures across steps
 *   noise      seeded smooth value noise: 4 lattice points per cycle,
 *              smoothstep-interpolated between hashed corners
 *   square_pwm pulse wave with live duty cycle: HIGH over the first
 *              `width` of each cycle, LOW after (width 0.5 = plain square
 *              complemented in phase; width is arena[param_buf+8])
 *
 * Only OP_LFO (dmxe_node_lfo/_buf) accepts the procedural ids; the static
 * curve op and the fused kernels stay LUT-only (chain fusion skips
 * procedural LFOs so the fused kernels never see them). */
enum {
    DMXE_CURVE_LINEAR   = 0,
    DMXE_CURVE_SMOOTH   = 1,
    DMXE_CURVE_SINE     = 2,
    DMXE_CURVE_TRIANGLE = 3,
    DMXE_CURVE_RAMP     = 4,
    DMXE_CURVE_SQUARE   = 5,
    DMXE_CURVE_COSINE   = 6,
    DMXE_CURVE_RAMP_DOWN = 7,
    DMXE_CURVE_EASE     = 8,
    DMXE_CURVE_BOUNCE   = 9,
    DMXE_N_CURVES       = 10,   /* LUT-backed forms (curve storage)  */
    DMXE_CURVE_RANDOM   = 10,   /* procedural: seeded random steps   */
    DMXE_CURVE_NOISE    = 11,   /* procedural: seeded smooth noise   */
    DMXE_CURVE_SQUARE_PWM = 12, /* procedural: PWM duty-cycle square */
    DMXE_N_FORMS        = 13    /* all valid form ids                */
};

/* Cuelist capacity of the engine core (one cuelist = one crossfade;
   dmx_show reserves the last slot for the programmer). */
#define DMXE_MAX_CLISTS 32u

/* ── Lifecycle ─────────────────────────────────────────────────────
   arena_size_floats: total float capacity of the arena (hard cap).
   max_ops: initial op-queue capacity (grows on demand, so it is a
   sizing hint, not a limit). Returns NULL on allocation failure. */

dmxe_engine_t *dmxe_engine_create(uint32_t arena_size_floats, uint32_t max_ops);
void           dmxe_engine_destroy(dmxe_engine_t *e);

/* ── Buffers ───────────────────────────────────────────────────────
   dmxe_buf_alloc bump-allocates `count` floats (the stride is padded up
   to a multiple of 8 so every vector stays 32-byte aligned) and returns
   the start handle, or DMXE_INVALID_BUF when the arena is exhausted.
   Handles are stable for the life of the engine. */

dmxe_buf_t   dmxe_buf_alloc(dmxe_engine_t *e, uint32_t count);
int          dmxe_buf_write(dmxe_engine_t *e, dmxe_buf_t buf, const float *data, uint32_t count);
int          dmxe_buf_fill(dmxe_engine_t *e, dmxe_buf_t buf, float value, uint32_t count);
const float *dmxe_buf_read(const dmxe_engine_t *e, dmxe_buf_t buf);
float       *dmxe_buf_ptr(dmxe_engine_t *e, dmxe_buf_t buf);   /* live mutable access */

/* ── Node builders ─────────────────────────────────────────────────
   Every builder appends one vector op to the uncompiled graph and
   returns 0 on success, -1 on error (see dmxe_error). Ranges are
   [handle, handle+count); dst may alias an input for in-place updates.
   Adding any node dirties the graph — the next dmxe_tick recompiles. */

int dmxe_node_zero      (dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count);
int dmxe_node_copy      (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);
int dmxe_node_add       (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count);
int dmxe_node_mult      (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count);
int dmxe_node_max       (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count);
int dmxe_node_min       (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count);
int dmxe_node_clamp     (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);
int dmxe_node_floor_frac(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);

/* Live scalar: k = arena[k_buf] re-read every tick (grand master etc). */
int dmxe_node_scale     (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, dmxe_buf_t k_buf, uint32_t count);
int dmxe_node_scale_imm (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float k, uint32_t count);
/* Exponential smoother (in-place state): dst += alpha * (target - dst). */
int dmxe_node_smooth    (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t target, dmxe_buf_t alpha_buf, uint32_t count);

int dmxe_node_mad       (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float mul, float add, uint32_t count);
int dmxe_node_map_limit (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float min_v, float max_v, uint32_t count);
int dmxe_node_gamma     (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float gamma, uint32_t count);
int dmxe_node_curve     (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count, uint8_t curve_id);
int dmxe_node_lerp      (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t a, dmxe_buf_t b, uint32_t count, float t);

/* LFO: dst[k] = clamp01(size + offset * curve_lut[phase_k]).
   phase advances at rate_hz from engine start; successive elements are
   phase-spread by offset/(count-1) (see OP_S_LFO in c/simd). */
int dmxe_node_lfo       (dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count,
                         uint8_t curve_id, float rate_hz, float offset, float size);
/* Same as dmxe_node_lfo but writes the hidden 9-float parameter block
   (rate, offset, size, start_us, bounce, swing, seed, pwm_width) into a
   CALLER-ALLOCATED buffer `param_buf` (dmxe_buf_alloc(e,9)) and emits the op
   against it. Holding `param_buf` lets a host rewrite rate/offset/size/swing/
   seed/pwm_width live between ticks (the interpreter re-reads
   arena[param_buf+0..2] and +5..8 every tick) WITHOUT recompiling the graph.
   start_us (arena[param_buf+3..4]) is stamped at emit time; leave it alone.
   `bounce` (arena[param_buf+5], 0/1) reflects the phase every cycle (0→1→0,
   ping-pong) instead of wrapping. `swing` (0..1) skews the phase so the
   waveform attacks over `swing` of the cycle and releases over the rest
   (0 = symmetric 50% duty); `seed` (0..1) drives the procedural random/noise
   forms; `pwm_width` (0..1) is the square_pwm duty cycle (ignored by the
   other forms). */
int dmxe_node_lfo_buf   (dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count,
                         uint8_t curve_id, float rate_hz, float offset, float size,
                         int bounce, float swing, float seed, float pwm_width,
                         dmxe_buf_t param_buf);

/* Gather/scatter through a float index vector (fixture selections).
   NOTE: like c/simd, the DAG scheduler reasons about [ptr, ptr+count)
   ranges only, so chain selection ops through their scratch buffers
   (gather -> modify -> scatter) exactly as emitted. */
int dmxe_node_gather    (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t base, dmxe_buf_t idx, uint32_t count);
int dmxe_node_scatter   (dmxe_engine_t *e, dmxe_buf_t dst_base, dmxe_buf_t values, dmxe_buf_t idx, uint32_t count);

/* HSV crossfade, shortest-path around the hue circle. from/to hold
   [h | s | v] planes of `count` elements each; dst gets [r | g | b]. */
int dmxe_node_fade_hsv   (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from, dmxe_buf_t to, uint32_t count, float t);
/* RGB -> RGBW conversion: src holds 3*count, dst gets 4*count floats. */
int dmxe_node_rgb_to_rgbw(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);

/* Cuelist crossfade: while cuelist cl_id is playing,
   dst = from + (to - from) * fade_progress (0 <= cl_id < DMXE_MAX_CLISTS). */
int dmxe_node_cuelist   (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from, dmxe_buf_t to, uint32_t count, uint8_t cl_id);

/* Programmer LTP override (topmost priority): dst[k] = val[k] wherever
   the live coverage buffer cov[k] != 0.  cov/val are plain arena
   buffers rewritten between ticks — no recompile needed to program a
   channel. */
int dmxe_node_prog_override(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t cov,
                            dmxe_buf_t val, uint32_t count);

/* Quantize 0..1 floats to byte-valued floats. The 16/24-bit variants
   write 2*count / 3*count floats starting at dst (big-endian order). */
int dmxe_node_quantize_8 (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);
int dmxe_node_quantize_16(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);
int dmxe_node_quantize_24(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count);

/* ── Fused node builders (mirror ts/dag/dmxe.ts; single-pass kernels,
   f64 accumulation inside — wire bytes after quantize match the unfused
   chains within 1 LSB) ────────────────────────────────────────────── */

/* One-pass effect: dst[idx[k]] += lfo_sample(k). Equivalent to
   gather + lfo + add + scatter on private scratch buffers. */
int dmxe_node_effect(dmxe_engine_t *e, dmxe_buf_t dst_base, dmxe_buf_t idx,
                     uint32_t count, uint8_t curve_id,
                     float rate_hz, float offset, float size);

/* One-pass additive wobble: dst[k] = base[k] + lfo_sample(k). */
int dmxe_node_lfo_add(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t base,
                      uint32_t count, uint8_t curve_id,
                      float rate_hz, float offset, float size);

/* One-pass cuelist crossfade + HTP blend: dst = max(dst, from+(to-from)*t).
   Operand order mirrors dmxe_node_cuelist (in1 = to, in2 = from). */
int dmxe_node_cuelist_max(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from,
                          dmxe_buf_t to, uint32_t count, uint8_t cl_id);

/* One-pass grand master to the wire: wire[k] = quantize8(clamp01(src[k]*gm)).
   gm is a live arena scalar (like dmxe_node_scale). */
int dmxe_node_scale_quantize_8(dmxe_engine_t *e, dmxe_buf_t wire, dmxe_buf_t src,
                               dmxe_buf_t gm_buf, uint32_t count);

/* ── Compile & run ─────────────────────────────────────────────────
   dmxe_compile DAG-sorts by dependency level, auto-fuses popular chains
   (gather+lfo+add+scatter, lfo+add, cuelist+max, scale+quantize8),
   fuses adjacent contiguous same-op nodes, picks 16/32-bit op packing,
   and loads the SIMD core. dmxe_compile_ex(e, 0) skips the chain fusion
   (byte-identical op sequences to pre-fusion graphs). dmxe_tick calls it
   automatically whenever the graph is dirty. */

int  dmxe_compile(dmxe_engine_t *e);
int  dmxe_compile_ex(dmxe_engine_t *e, int auto_fuse);
void dmxe_tick(dmxe_engine_t *e, uint64_t delta_us);

/* ── Cuelist control ───────────────────────────────────────────────
   A cuelist here is one crossfade driven by dmxe_node_cuelist nodes.
   play/go start the fade from the current engine time; a looping
   cuelist restarts the fade each time it completes. Fade time defaults
   to 1 s; fade_us = 0 snaps instantly. */

void dmxe_cuelist_play(dmxe_engine_t *e, uint32_t id, int loop);
void dmxe_cuelist_stop(dmxe_engine_t *e, uint32_t id);
/* Non-zero while cuelist `id` has been triggered (crossfading or held
   at the target). Used to report live state to mirror clients. */
int  dmxe_cuelist_playing(dmxe_engine_t *e, uint32_t id);
void dmxe_cuelist_go(dmxe_engine_t *e, uint32_t id);
void dmxe_cuelist_set_fade(dmxe_engine_t *e, uint32_t id, uint32_t fade_us);

/* ── Curves ──────────────────────────────────────────────────────── */

/* Replace one of the ten 1024-entry curve LUTs (id < DMXE_N_CURVES).
   Takes effect on the next tick; no recompile needed. */
void dmxe_curve_set(dmxe_engine_t *e, uint8_t curve_id, const float *lut1024);

/* Read back one of the built-in curve LUTs (id < DMXE_N_CURVES), or NULL
   when out of range. Lets tests/mirrors hash the tables for cross-language
   parity without re-deriving the formulas. */
const float *dmxe_curve_get(dmxe_engine_t *e, uint8_t curve_id);

/* ── Output & introspection ──────────────────────────────────────── */

/* Convert a buffer of byte-valued floats (post dmxe_node_quantize_*)
   into a DMX byte array. Returns 0 on success, -1 on bad range. */
int dmxe_wire_u8(const dmxe_engine_t *e, dmxe_buf_t buf, uint8_t *out, uint32_t count);

uint64_t    dmxe_time_us(const dmxe_engine_t *e);
uint32_t    dmxe_program_len(const dmxe_engine_t *e);   /* incl. END op; 0 until compiled */
int         dmxe_program_16bit(const dmxe_engine_t *e); /* 1 when op packing is 16-bit */
const char *dmxe_error(const dmxe_engine_t *e);         /* NULL when no sticky error */

/* Arena telemetry (floats): used ≤ capacity always; when used would
   pass capacity, dmxe_buf_alloc grows the arena geometrically instead
   of failing, so capacity > the caller's initial estimate means the
   estimate drifted and should be corrected (see todo/24). */
uint32_t    dmxe_arena_used(const dmxe_engine_t *e);
uint32_t    dmxe_arena_capacity(const dmxe_engine_t *e);

#ifdef __cplusplus
}
#endif

#endif /* DMXE_H */
