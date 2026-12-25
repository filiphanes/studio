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
 *     dmxe_buf_t k    = dmxe_buf_alloc(e, 1);
 *     dmxe_buf_t dmx  = dmxe_buf_alloc(e, 8);
 *     dmxe_buf_fill(e, base, 0.25f, 8);
 *     dmxe_buf_fill(e, k, 0.5f, 1);          // live: rewrite it any time
 *     dmxe_node_scale(e, dmx, base, k, 8);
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

/* Effect forms: what one cycle looks like, 0..1. Ids 0..DMXE_N_CURVES-1 are
 * tables of 1024 points (dmxe_curve_set / core_init_curves), read with linear
 * interpolation; the rest are computed. All are pure functions of the phase and
 * the seed, so C and wasm give the same samples.
 *
 *   ramp       t                            (rising sawtooth)
 *   smooth     smoothstep t²(3-2t)          (S-curve)
 *   sine       0.5 - 0.5*cos(2πt)          (starts low)
 *   cosine     0.5 + 0.5*cos(2πt)          (starts high)
 *   ramp_down  1 - t                        (falling sawtooth)
 *   bounce     1 - (2t-1)²                  (parabolic arc)
 *   random     8 seeded levels per cycle, in steps
 *   noise      4 seeded levels per cycle, smoothstep between them
 *   square_pwm HIGH over the first `width` of the cycle, LOW after
 *
 * Every place in the wave draws its own random and noise levels, and they go
 * on from cycle to cycle. The static curve op takes the table forms only. */
enum {
    DMXE_CURVE_RAMP     = 0,
    DMXE_CURVE_SMOOTH   = 1,
    DMXE_CURVE_SINE     = 2,
    DMXE_CURVE_TRIANGLE = 3,
    DMXE_CURVE_SQUARE   = 4,
    DMXE_CURVE_COSINE   = 5,
    DMXE_CURVE_RAMP_DOWN = 6,
    DMXE_CURVE_BOUNCE   = 7,
    DMXE_N_CURVES       = 8,    /* LUT-backed forms (curve storage)  */
    DMXE_CURVE_RANDOM   = 8,    /* procedural: seeded random steps   */
    DMXE_CURVE_NOISE    = 9,    /* procedural: seeded smooth noise   */
    DMXE_CURVE_SQUARE_PWM = 10, /* procedural: PWM duty-cycle square */
    DMXE_N_FORMS        = 11    /* all valid form ids                */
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

/* The colors that the curve of an effect goes through, for those that take one.
   `cells` has them one after another, `size` bytes each: red, green, blue and,
   where there are 4, the share that it has of them. Every channel uses those of
   its part, parts[k]; one of 0 colors leaves the channel alone. The caller owns
   it all and may change it between ticks. */
typedef enum {
    DMXE_COLORS_EVEN = 0,   /* in steps, of each as much */
    DMXE_COLORS_SHARE,      /* in steps as wide as their shares (`upto`; even without) */
    DMXE_COLORS_SMOOTH,     /* from the first over into each next, to the last */
    DMXE_COLORS_RING        /* the same, and from the last into the first again */
} dmxe_steps_t;
typedef struct { uint32_t first, count; } dmxe_part_t;
typedef struct {
    const uint8_t     *cells;
    const uint32_t    *upto;    /* per color the shares of all up to it and its own, or NULL */
    const float       *levels;  /* [256] the level of a byte */
    const dmxe_part_t *parts;
    uint8_t            size, steps;
} dmxe_colors_t;
/* What a channel takes of a color. */
enum { DMXE_COLOR_RED, DMXE_COLOR_GREEN, DMXE_COLOR_BLUE,
       DMXE_COLOR_WHITE,    /* the least of the three */
       DMXE_COLOR_LEVEL };  /* the most of the three */

/* One row of an effect, in place over a selection. For each k < count, with
   c = the form CURVE at phase PHASE - SPREAD * place[k], or with `colors` what
   COLOR is in the one that the form is at:

     v = dst_base[index[k]]
     dst_base[index[k]] = clamp01(v * (MUL + MUL_C * c) + ADD + ADD_C * c)

   `sel` holds the count indices followed by the count places (0..1) in the
   wave and, with `colors`, the count parts of them; `params` is a block of
   DMXE_FX_PARAMS floats the caller owns and rewrites between ticks: it advances
   PHASE (0..1) and TURN (whole cycles, for the seeded forms) itself. MUL 1 and
   the other three 0 leave dst alone. `colors` (or NULL) outlives the engine. */
enum {
    DMXE_FX_CURVE = 0,  /* DMXE_CURVE_* */
    DMXE_FX_PHASE, DMXE_FX_TURN, DMXE_FX_SPREAD,
    DMXE_FX_SWING,      /* the first half of the form in this share of the cycle, 0 = off */
    DMXE_FX_WIDTH,      /* square_pwm: the HIGH share */
    DMXE_FX_SEED,       /* random, noise: 0..1 */
    DMXE_FX_COLOR,      /* DMXE_COLOR_* */
    DMXE_FX_MUL, DMXE_FX_MUL_C, DMXE_FX_ADD, DMXE_FX_ADD_C,
    DMXE_FX_PARAMS
};
int dmxe_node_effect    (dmxe_engine_t *e, dmxe_buf_t dst_base, dmxe_buf_t sel,
                         uint32_t count, dmxe_buf_t params, const dmxe_colors_t *colors);
/* A form at phase t (0..1) of the first cycle, at place 0. */
float dmxe_form_at      (const dmxe_engine_t *e, uint8_t curve_id, float t,
                         float swing, float width, float seed);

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

/* A cuelist over what is under it, in place, while cuelist cl_id plays (0 <= cl_id < DMXE_MAX_CLISTS; one that is
   stopped changes nothing and costs no loop). `planes` are four times count floats, `stride` apart: of the look it
   fades to the values times their amounts and the amounts (0: not its channel, 1: all its own), then the same two of
   the look it fades from. With v and a = from + (to - from) * fade_progress, both times the live scalar `level`:
   max(dst, v), dst * (1 - a) + v, min(dst, 1 - a + v) or dst * (1 - a + v). An amount of 0 changes nothing in any. */
typedef enum { DMXE_MIX_MAX, DMXE_MIX_OVER, DMXE_MIX_MIN, DMXE_MIX_MULT } dmxe_mix_t;
int dmxe_node_cuelist   (dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t planes, uint32_t stride, dmxe_buf_t level,
                         uint32_t count, uint8_t cl_id, dmxe_mix_t mix);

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

/* ── Fused node builders: single-pass kernels ─────────────────────── */

/* One-pass grand master to the wire: wire[k] = quantize8(clamp01(src[k]*gm)).
   gm is a live arena scalar (like dmxe_node_scale). */
int dmxe_node_scale_quantize_8(dmxe_engine_t *e, dmxe_buf_t wire, dmxe_buf_t src,
                               dmxe_buf_t gm_buf, uint32_t count);

/* ── Compile & run ─────────────────────────────────────────────────
   dmxe_compile DAG-sorts by dependency level, auto-fuses popular chains
   (scale+quantize8),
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
/* How far its fade is after the last tick, 0..1; 0 while it is stopped. */
float dmxe_cuelist_progress(const dmxe_engine_t *e, uint32_t id);
void dmxe_cuelist_go(dmxe_engine_t *e, uint32_t id);
void dmxe_cuelist_set_fade(dmxe_engine_t *e, uint32_t id, uint32_t fade_us);

/* ── Curves ──────────────────────────────────────────────────────── */

/* Replace one of the eight 1024-entry curve LUTs (id < DMXE_N_CURVES).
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
