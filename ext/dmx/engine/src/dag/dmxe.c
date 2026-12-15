/* dmxe — c/ DAG engine: declarative node graph, compiled to a flat
 * vector program executed by the embedded interpreter core.
 *
 * One self-contained translation unit (see dmxe.h for the API). The
 * former c/simd/ core lives here: op structs, the Structure-of-Arrays
 * program interpreter (16/32-bit slot packing), curve LUTs, cuelist
 * fade state, and the DAG optimizer (dependency-level sort + adjacent
 * op fusion). dmx_show compiles against this surface only.
 *
 * Threading: node builders / dmxe_compile / dmxe_tick are
 * single-threaded. Cuelist control (dmxe_cuelist_*) and the program
 * swap inside dmxe_compile take the core lock, so they may be issued
 * from a control thread while the tick loop runs.
 */

/* posix_memalign (the arena) is POSIX.1-2001, not C99: under -std=c99
   glibc and musl declare it only when asked. Before any include. */
#if !defined(_POSIX_C_SOURCE) || _POSIX_C_SOURCE < 200112L
#undef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200112L
#endif

#include "dmxe.h"

/* Cross-language parity: TS (and wasm) have no FMA — every mul and add
   must round separately, exactly like the TS Math.fround discipline.
   clang would otherwise contract a+b*c into fmadd (single rounding),
   producing sporadic 1-ulp differences that break the byte-parity hashes
   in test_dag.c (todo/06 forms). The fused kernels only promise "within
   1 LSB post-quantize", so losing contraction there is safe too. */
#pragma STDC FP_CONTRACT OFF
#include "dmxe_math.h"

#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ── internal constants ────────────────────────────────────────────── */

#define DMXE_ALIGN         64u        /* arena + curve LUT alignment     */
#define DMXE_CURVE_N      1024u       /* curve LUT entries per curve     */
#define DMXE_MAX_PROG    262144u      /* program op cap (incl. END)      */
#define DMXE_DEFAULT_CL_FADE_US 1000000u  /* 1 s cuelist fade            */

/* Arena slot index width inside op structs. Override on memory-
   constrained targets (ESP32) via -DDMXE_SLOT_T=uint16_t. */
#ifndef DMXE_SLOT_T_DEFINED
#define DMXE_SLOT_T_DEFINED
#ifndef DMXE_SLOT_T
#define DMXE_SLOT_T uint32_t
#endif
typedef DMXE_SLOT_T dmxe_slot_t;
#endif

/* Scratch width for the dag-sort dependency levels. Levels are computed
   in a scratch array — unbounded, so deep graphs sort correctly
   regardless of the 8-bit level field (which is clamped for external
   readers). Override to a smaller type on memory-constrained targets
   that only run small dags (ESP32): uint16_t / uint8_t halve / quarter
   the scratch, at the cost of capping levels at the type's max (2^16-1
   / 255 — the classic bounded behavior) for graphs deeper than that.
   Set via -DDMXE_LEVEL_T=uint16_t at compile time. */
#ifndef DMXE_LEVEL_T
#define DMXE_LEVEL_T uint32_t
#endif
#define DMXE_IDX_NONE   ((dmxe_slot_t)-1)

/* Slot pointer width is decided at *runtime* (per program, at load
   time): if every index a program references fits in 16 bits, it is
   packed into op16_t (16 B); otherwise it stays 32-bit. */
typedef enum { DMXE_SLOT_W16 = 2, DMXE_SLOT_W32 = 4 } dmxe_slot_width_t;

/* ── op program ─────────────────────────────────────────────────────── */

typedef enum {
    OP_END         = 0,
    OP_COPY,
    OP_ZERO,
    OP_ADD,
    OP_MULT,
    OP_MAX,
    OP_MIN,
    OP_CLAMP,
    OP_SCALE,
    OP_SMOOTH,
    OP_FLOOR_FRAC,
    OP_MAD,
    OP_GATHER,
    OP_SCATTER,
    OP_LFO,
    OP_CURVE,
    OP_LERP,
    OP_MAP_LIMIT,
    OP_GAMMA,
    OP_FADE_HSV,
    OP_CUELIST,
    OP_RGB_TO_RGBW,
    OP_QUANTIZE_16,
    OP_QUANTIZE_24,
    OP_QUANTIZE_8,
    /* ── Fused opcodes: single-pass kernels for popular chains,
       accumulating in f64 (DMX delivers post-quantize wire bytes, so
       sub-ulp differences are invisible after quantize).
       25 gather+lfo+add+scatter (effect cycle)
       26 cuelist crossfade + max (HTP blend)
       27 scale + quantize8       (grand master + wire path)
       28 lfo + add               (additive wobble) */
    OP_EFFECT,
    OP_CUELIST_MAX,
    OP_SCALE_Q8,
    OP_LFO_ADD,
    /* 29 programmer LTP override: dst[i] = val[i] where cov[i] != 0
       (in-place, topmost priority — mirrors the TS engine's coverage
       bitset + value array applied after effects, before grand master) */
    OP_PROG_OVERRIDE,
} opcode_t;

typedef struct {
    dmxe_slot_t out;
    dmxe_slot_t in1;
    dmxe_slot_t in2;
    dmxe_slot_t count;

    uint8_t  opcode;
    uint8_t  level;
    uint8_t  curve_id;
    uint8_t  flags;

    union {
        float    f;
        uint32_t u32;
        int32_t  i32;
    } arg;
} op_t;

/* 16-bit packed form used when the program fits (runtime decision). */
typedef struct {
    uint8_t  opcode;
    uint8_t  level;
    uint8_t  curve_id;
    uint8_t  flags;

    uint16_t out;
    uint16_t in1;
    uint16_t in2;
    uint16_t count;

    union {
        float    f;
        uint32_t u32;
        int32_t  i32;
    } arg;
} op16_t;

typedef struct {
    uint8_t  playing;
    uint8_t  looping;
    uint32_t current_cue;
    uint64_t trigger_us;
    float    fade_progress;
} clist_t;

/* One recorded dmxe_buf_alloc() result. Buffers are bump-allocated, so
   the table is sorted by `start` and covers [0, arena_used) without
   gaps. The optimizer uses it to map an arena range to the buffer(s) it
   belongs to (e.g. a gather/scatter base is a whole universe buffer even
   though op->count is only the selection width). */
typedef struct {
    dmxe_slot_t start;
    uint32_t    size;
} dmxe_buf_span_t;

/* ── engine + core state ────────────────────────────────────────────── */

typedef struct {
    float    curves[DMXE_N_CURVES * DMXE_CURVE_N]
        __attribute__((aligned(DMXE_ALIGN)));

    void             *program;
    dmxe_slot_width_t slot_width;
    uint8_t           owns_program;
    uint32_t          program_len;

    uint64_t time_us;

    clist_t cuelists[DMXE_MAX_CLISTS];

#ifdef DMXE_FREERTOS
    portMUX_TYPE lock;
#else
    __attribute__((aligned(64))) uint8_t lock;
#endif
} core_t;

struct dmxe_engine_s {
    float    *arena;             /* owned, 64-byte aligned */
    uint32_t  arena_capacity;
    uint32_t  arena_used;

    op_t     *ops;               /* uncompiled node queue (grows) */
    uint32_t  ops_count;
    uint32_t  ops_capacity;

    /* Allocated buffer spans in handle order (bump allocator). Used by
       dag_sort/fuse_chains for whole-buffer base dependencies and
       per-buffer touch counts. bufs_ok == 0 when recording a span failed
       (the optimizer then falls back to op->count ranges). */
    dmxe_buf_span_t *bufs;
    uint32_t  n_bufs;
    uint32_t  cap_bufs;
    int       bufs_ok;

    core_t    core;              /* curves, cuelist state, program */

    /* core_load() borrows the caller's buffer when the program needs
       32-bit slots (owns_program == 0). Keep the staging buffer alive
       for exactly that case; freed on recompile/destroy. */
    op_t     *staging;
    int       staging_borrowed;

    uint32_t cl_fade_us[DMXE_MAX_CLISTS];

    int  is_compiled;
    int  sticky;             /* resource failure: compile refuses to run */
    char error[96];
};

#ifdef DMXE_FREERTOS
  #define LOCK_ACQUIRE(c)  portENTER_CRITICAL(&(c)->lock)
  #define LOCK_RELEASE(c)  portEXIT_CRITICAL(&(c)->lock)
#else
  static inline void core_spin_acquire(void *lock)
  {
      while (atomic_flag_test_and_set_explicit((atomic_flag *)lock,
                                                memory_order_acquire)) {
      }
  }
  static inline void core_spin_release(void *lock)
  {
      atomic_flag_clear_explicit((atomic_flag *)lock, memory_order_release);
  }
  #define LOCK_ACQUIRE(c)  core_spin_acquire(&(c)->lock)
  #define LOCK_RELEASE(c)  core_spin_release(&(c)->lock)
#endif

/* ── arena alloc ────────────────────────────────────────────────────── */

static float *dmxe_alloc(uint32_t n)
{
    float *p = NULL;
    if (posix_memalign((void **)&p, DMXE_ALIGN,
                       (size_t)n * sizeof(float)) != 0)
        return NULL;
    memset(p, 0, (size_t)n * sizeof(float));
    return p;
}

static void dmxe_free(float *p)
{
    free(p);
}

/* ── kernels (vector math, one per opcode) ─────────────────────────── */

__attribute__((always_inline))
static inline void k_copy(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ if (dst != src) memmove(dst, src, (size_t)n * sizeof(float)); }

__attribute__((always_inline))
static inline void k_zero(float *__restrict dst, dmxe_slot_t n)
{ memset(dst, 0, (size_t)n * sizeof(float)); }

__attribute__((always_inline))
static inline void k_add(float *__restrict dst, dmxe_slot_t n, const float *__restrict a, const float *__restrict b)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = a[k] + b[k]; }

__attribute__((always_inline))
static inline void k_mult(float *__restrict dst, dmxe_slot_t n, const float *__restrict a, const float *__restrict b)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = a[k] * b[k]; }

__attribute__((always_inline))
static inline void k_max(float *__restrict dst, dmxe_slot_t n, const float *__restrict a, const float *__restrict b)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = fmaxf(a[k], b[k]); }

__attribute__((always_inline))
static inline void k_min(float *__restrict dst, dmxe_slot_t n, const float *__restrict a, const float *__restrict b)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = fminf(a[k], b[k]); }

__attribute__((always_inline))
static inline void k_gather(float *__restrict dst, dmxe_slot_t n, const float *__restrict base, const float *__restrict idx)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = base[(dmxe_slot_t)idx[k]]; }

__attribute__((always_inline))
static inline void k_scatter(float *__restrict dst, dmxe_slot_t n, const float *__restrict val, const float *__restrict idx)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[(dmxe_slot_t)idx[k]] = val[k]; }

__attribute__((always_inline))
static inline void k_clamp(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = dmxe_clamp01f(src[k]); }

__attribute__((always_inline))
static inline void k_curve(float *__restrict dst, dmxe_slot_t n, const float *__restrict src,
                            const float *curves, uint8_t cid)
{
    const float cd = (float)(DMXE_CURVE_N - 1);
    const float *lut = &curves[(unsigned)cid * DMXE_CURVE_N];
    for (dmxe_slot_t k = 0; k < n; k++) {
        float t = dmxe_clamp01f(src[k]); int i = (int)(t * cd + 0.5f);
        dst[k] = lut[i];
    }
}

__attribute__((always_inline))
static inline void k_lerp(float *__restrict dst, dmxe_slot_t n, const float *__restrict a, const float *__restrict b, float t)
{ t = dmxe_clamp01f(t); for (dmxe_slot_t k = 0; k < n; k++) dst[k] = a[k] + (b[k] - a[k]) * t; }

__attribute__((always_inline))
static inline void k_mad(float *__restrict dst, dmxe_slot_t n, const float *__restrict src, float mul, float add)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = src[k] * mul + add; }

__attribute__((always_inline))
static inline void k_scale(float *__restrict dst, dmxe_slot_t n, const float *__restrict src, float s)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = src[k] * s; }

__attribute__((always_inline))
static inline void k_smooth(float *__restrict dst, dmxe_slot_t n, const float *__restrict tg, float a)
{ a = dmxe_clamp01f(a); for (dmxe_slot_t k = 0; k < n; k++) dst[k] = dst[k] + a * (tg[k] - dst[k]); }

__attribute__((always_inline))
static inline void k_limit(float *__restrict dst, dmxe_slot_t n, const float *__restrict src, float mn, float mx)
{ float r = mx - mn; for (dmxe_slot_t k = 0; k < n; k++) { float v = mn + src[k] * r; dst[k] = fminf(fmaxf(v, mn), mx); } }

static inline void k_cuelist(float *__restrict dst,
                              dmxe_slot_t n,
                              const float *__restrict to_vals,
                              const float *__restrict from_vals,
                              uint8_t cl_id,
                              const clist_t *cuelists)
{
    if (cl_id >= DMXE_MAX_CLISTS) return;

    const clist_t *cl = &cuelists[cl_id];
    if (!cl->playing) return;

    float t = dmxe_clamp01f(cl->fade_progress);
    for (dmxe_slot_t k = 0; k < n; k++) {
        dst[k] = from_vals[k] + (to_vals[k] - from_vals[k]) * t;
    }
}

/* Programmer LTP override (topmost priority, after effects): replace
   dst[k] with val[k] wherever the coverage buffer is non-zero.  The
   coverage/values are plain arena buffers the show engine rewrites live
   between ticks, so programming a channel never needs a recompile. */
static inline void k_prog_override(float *__restrict dst, dmxe_slot_t n,
                                   const float *__restrict cov,
                                   const float *__restrict val)
{
    for (dmxe_slot_t k = 0; k < n; k++) {
        if (cov[k] != 0.0f) dst[k] = val[k];
    }
}

/* ── Fused kernels ────────────────────────────────────────────────────
   Single-pass versions of popular chains. Phase/index math is identical
   to k_lfo; the sample add / crossfade use native float arithmetic —
   the same f32 precision as every other kernel. (TS keeps these
   intermediates in f64 only because JS numbers are doubles; with float
   math the fused results are bit-exact with the unfused chains, and any
   TS/C difference is sub-ulp, invisible after quantize.) */

static inline void k_effect(float *__restrict dst, dmxe_slot_t n,
                            const float *__restrict idx,
                            const float *curves, uint8_t curve_id,
                            float rate_hz, float offset, float size,
                            uint64_t time_us, uint64_t start_us)
{
    const float cd = (float)(DMXE_CURVE_N - 1);
    const float *lut = &curves[(unsigned)curve_id * DMXE_CURVE_N];
    uint64_t dt = (time_us >= start_us) ? (time_us - start_us) : 0u;

    float bp = (float)dt * 1e-6f * rate_hz;
    bp -= (float)(int)bp;

    float denom = (n <= 1) ? 1.0f : (float)(n - 1);
    float ps = (n <= 1) ? 0.0f : offset / denom;
    for (dmxe_slot_t k = 0; k < n; k++) {
        dmxe_slot_t dst_idx = (dmxe_slot_t)idx[k];
        float t = bp + (float)k * ps;
        t -= (float)(int)t;
        if (t < 0.0f) t += 1.0f;

        int i = (int)(t * cd + 0.5f);
        float sample = dmxe_clamp01f(size + offset * lut[i]);
        dst[dst_idx] += sample;
    }
}

static inline void k_lfo_add(float *__restrict dst, dmxe_slot_t n,
                             const float *__restrict base,
                             const float *curves, uint8_t curve_id,
                             float rate_hz, float offset, float size,
                             uint64_t time_us, uint64_t start_us)
{
    const float cd = (float)(DMXE_CURVE_N - 1);
    const float *lut = &curves[(unsigned)curve_id * DMXE_CURVE_N];
    uint64_t dt = (time_us >= start_us) ? (time_us - start_us) : 0u;

    float bp = (float)dt * 1e-6f * rate_hz;
    bp -= (float)(int)bp;

    float denom = (n <= 1) ? 1.0f : (float)(n - 1);
    float ps = (n <= 1) ? 0.0f : offset / denom;
    for (dmxe_slot_t k = 0; k < n; k++) {
        float t = bp + (float)k * ps;
        t -= (float)(int)t;
        if (t < 0.0f) t += 1.0f;

        int i = (int)(t * cd + 0.5f);
        float sample = dmxe_clamp01f(size + offset * lut[i]);
        dst[k] = base[k] + sample;
    }
}

static inline void k_cuelist_max(float *__restrict dst, dmxe_slot_t n,
                                 const float *__restrict to_vals,
                                 const float *__restrict from_vals,
                                 uint8_t cl_id,
                                 const clist_t *cuelists)
{
    if (cl_id >= DMXE_MAX_CLISTS) return;

    const clist_t *cl = &cuelists[cl_id];
    if (!cl->playing) return;

    float t = dmxe_clamp01f(cl->fade_progress);
    if (t >= 1.0f) {
        for (dmxe_slot_t k = 0; k < n; k++)
            if (to_vals[k] > dst[k]) dst[k] = to_vals[k];
        return;
    }
    for (dmxe_slot_t k = 0; k < n; k++) {
        float v = from_vals[k] + (to_vals[k] - from_vals[k]) * t;
        if (v > dst[k]) dst[k] = v;
    }
}

/* grand master straight to the wire: existing quantize semantics (rintf). */
static inline void k_scale_q8(float *__restrict dst, dmxe_slot_t n,
                              const float *__restrict src, float gm)
{
    for (dmxe_slot_t k = 0; k < n; k++)
        dst[k] = (float)dmxe_quantize_u8(dmxe_clamp01f(src[k] * gm));
}

__attribute__((always_inline))
static inline void k_q8(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ for (dmxe_slot_t k = 0; k < n; k++) dst[k] = (float)dmxe_quantize_u8(src[k]); }

__attribute__((always_inline))
static inline void k_q16(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ for (dmxe_slot_t k = 0; k < n; k++) { uint32_t v=(uint32_t)(dmxe_clamp01f(src[k])*65535.0f+0.5f); if(v>65535)v=65535; dst[k*2]=(float)((v>>8)&0xFF); dst[k*2+1]=(float)(v&0xFF); } }

__attribute__((always_inline))
static inline void k_q24(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ for (dmxe_slot_t k = 0; k < n; k++) { uint32_t v=(uint32_t)(dmxe_clamp01f(src[k])*16777215.0f+0.5f); if(v>16777215)v=16777215; dst[k*3]=(float)((v>>16)&0xFF); dst[k*3+1]=(float)((v>>8)&0xFF); dst[k*3+2]=(float)(v&0xFF); } }

__attribute__((always_inline))
static inline void k_floor_frac(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{ for (dmxe_slot_t k = 0; k < n; k++) { float v=src[k]; dst[k]=v-floorf(v); } }

/* ── Procedural effect forms (todo/06) ────────────────────────────────
   Seeded random-steps + smooth value noise, sampled from the LFO phase.
   Determinism contract (mirror parity + replay): pure functions of the
   phase and seed — no state, no wall clock. The u32 hash is exact integer
   arithmetic in both languages (TS mirrors with Math.imul/>>>0), and every
   float conversion happens at identical f32 precision on both sides, so
   C / TS / wasm produce bit-identical samples. */

/* murmur3-style u32 finalizer: avalanche one word in ~2.5 multiplies. */
static inline uint32_t dmxe_hash_u32(uint32_t x)
{
    x ^= x >> 16; x *= 2246822519u;
    x ^= x >> 13; x *= 3266489917u;
    x ^= x >> 16;
    return x;
}

/* Seed leaf value (f32 in [0,1]) → hash domain. The multiply rounds to f32
   identically both sides; values ≥ 1 clamp to 0xFFFFFFFF (a bare cast of
   the rounded 2³² would be UB), NaN/negative → 0. */
static inline uint32_t dmxe_seed_bits(float seed01)
{
    float s = seed01 * 4294967295.0f;
    if (!(s > 0.0f)) return 0u;
    if (s >= 4294967295.0f) return 0xFFFFFFFFu;
    return (uint32_t)s;
}

/* Random steps: 8 constant levels per cycle, level_i = U32(seed,i)/2³².
   Phase spread across fixtures lands them on different steps → a chase. */
static inline float dmxe_form_random(float t, uint32_t seed)
{
    int step = (int)(t * 8.0f);
    if (step < 0) step = 0;
    if (step > 7) step = 7;
    uint32_t h = dmxe_hash_u32(seed ^ (uint32_t)step * 0x9E3779B1u);
    return (float)h * (1.0f / 4294967296.0f);
}

/* Smooth value noise: 4 hashed lattice corners per cycle, smoothstep-faded
   between neighbours (no hot-path trig — parity-safe by construction). */
static inline float dmxe_form_noise(float t, uint32_t seed)
{
    float x = t * 4.0f;
    float fi = floorf(x);
    float fr = x - fi;
    uint32_t i = (uint32_t)(int)fi;
    uint32_t g0 = dmxe_hash_u32(seed ^ i * 0x9E3779B1u);
    uint32_t g1 = dmxe_hash_u32(seed ^ (i + 1u) * 0x9E3779B1u);
    float a = (float)g0 * (1.0f / 4294967296.0f);
    float b = (float)g1 * (1.0f / 4294967296.0f);
    float w = fr * fr * (3.0f - 2.0f * fr);
    return a + (b - a) * w;
}

/* Pulse wave with live duty cycle (todo/06 slice 2): HIGH over the first
   `w` fraction of the (swing/bounce-reshaped) phase, LOW after. w = 0.5 is
   the plain square complemented in phase; both edges stay sample-exact. */
static inline float dmxe_form_square_pwm(float t, float w)
{
    return (t < w) ? 1.0f : 0.0f;
}

static inline void k_lfo(float *__restrict dst, dmxe_slot_t n,
                          const float *curves, uint8_t curve_id,
                          float rate_hz, float offset, float size,
                          uint64_t time_us, uint64_t start_us,
                          float swing, float seed01, int bounce, float pwm)
{
    const float cd = (float)(DMXE_CURVE_N - 1);
    /* Procedural forms (random/noise) sample from the phase + seed instead
       of a LUT; ids are validated < DMXE_N_FORMS by the builders, and chain
       fusion never folds a procedural LFO into the LUT-only fused kernels. */
    const unsigned fid = (unsigned)curve_id;
    const int procedural = (fid >= (unsigned)DMXE_N_CURVES);
    const float *lut = &curves[(fid < (unsigned)DMXE_N_CURVES ? fid : 0u) * DMXE_CURVE_N];
    const uint32_t seed = dmxe_seed_bits(seed01);
    uint64_t dt = (time_us >= start_us) ? (time_us - start_us) : 0u;

    float bp = (float)dt * 1e-6f * rate_hz;
    bp -= (float)(int)bp;

    float denom = (n <= 1) ? 1.0f : (float)(n - 1);
    float ps = (n <= 1) ? 0.0f : offset / denom;
    for (dmxe_slot_t k = 0; k < n; k++) {
        float t = bp + (float)k * ps;
        t -= (float)(int)t;
        if (t < 0.0f) t += 1.0f;
        if (swing > 0.0f && swing < 1.0f) {   /* asymmetric attack (todo/06) */
            t = (t < swing) ? (0.5f * t / swing)
                            : (0.5f + 0.5f * (t - swing) / (1.0f - swing));
        }
        if (bounce) {               /* reflect each cycle: phase 0→1→0 */
            float s = 2.0f * t - 1.0f;
            s = (s < 0.0f) ? -s : s;
            t = 1.0f - s;
        }

        float sample;
        if (procedural) {
            if (fid == (unsigned)DMXE_CURVE_SQUARE_PWM)
                sample = dmxe_form_square_pwm(t, pwm);
            else if (fid == (unsigned)DMXE_CURVE_NOISE)
                sample = dmxe_form_noise(t, seed);
            else
                sample = dmxe_form_random(t, seed);
        }
        else {
            int i = (int)(t * cd + 0.5f);
            sample = lut[i];
        }
        dst[k] = dmxe_clamp01f(size + offset * sample);
    }
}

static inline void k_gamma(float *__restrict dst, dmxe_slot_t n, const float *__restrict src, float g)
{
    for (dmxe_slot_t k = 0; k < n; k++) {
        float v = fmaxf(src[k], 0.0f);
        dst[k] = (v > 0.0f) ? exp2f(g * log2f(v)) : 0.0f;
    }
}

static inline void k_hsv(float *__restrict dst, dmxe_slot_t n, const float *__restrict from, const float *__restrict to, float t)
{
    t = dmxe_clamp01f(t);

    const float *h0 = from, *s0 = from + n, *v0 = from + 2 * n;
    const float *h1 = to,   *s1 = to + n,   *v1 = to + 2 * n;
    float *r_out = dst, *g_out = dst + n, *b_out = dst + 2 * n;

    for (dmxe_slot_t k = 0; k < n; k++) {
        float dh = h1[k] - h0[k];
        dh -= (float)(int)(dh + (dh >= 0.0f ? 0.5f : -0.5f));

        float h = h0[k] + dh * t;
        h -= (float)(int)h;
        if (h < 0.0f) h += 1.0f;

        float s = s0[k] + (s1[k] - s0[k]) * t;
        float v = v0[k] + (v1[k] - v0[k]) * t;
        float h6 = h * 6.0f;

        float rc = dmxe_clamp01f(fabsf(h6 - 3.0f) - 1.0f);
        float gc = dmxe_clamp01f(2.0f - fabsf(h6 - 2.0f));
        float bc = dmxe_clamp01f(2.0f - fabsf(h6 - 4.0f));

        r_out[k] = v * (1.0f - s * (1.0f - rc));
        g_out[k] = v * (1.0f - s * (1.0f - gc));
        b_out[k] = v * (1.0f - s * (1.0f - bc));
    }
}

static inline void k_rgbw(float *__restrict dst, dmxe_slot_t n, const float *__restrict src)
{
    const float *r_in = src, *g_in = src + n, *b_in = src + 2 * n;
    float *r_out = dst, *g_out = dst + n, *b_out = dst + 2 * n, *w_out = dst + 3 * n;

    for (dmxe_slot_t k = 0; k < n; k++) {
        float r = r_in[k], g = g_in[k], b = b_in[k];
        float w = fminf(r, fminf(g, b));

        r_out[k] = r - w;
        g_out[k] = g - w;
        b_out[k] = b - w;
        w_out[k] = w;
    }
}

/* ── DAG optimizer: dependency levels ───────────────────────────────── */

typedef enum {
    DEP_NONE  = 0,
    DEP_RAW   = 1,
    DEP_WAR   = 2,
    DEP_WAW   = 4,
} dep_kind_t;

/* One arena range touched by an op. */
typedef struct {
    dmxe_slot_t start;
    uint32_t    count;
} dmxe_range_t;

/* Buffer spans are bump-allocated in increasing handle order, so the
   span containing `slot` is found by binary search. Returns -1 when the
   span table is unavailable/incomplete. */
static int buf_index_of_slot(const dmxe_engine_t *e, dmxe_slot_t slot)
{
    if (!e || !e->bufs_ok || slot >= e->arena_used || e->n_bufs == 0)
        return -1;
    uint32_t lo = 0, hi = e->n_bufs;
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2u;
        if (e->bufs[mid].start <= slot) lo = mid + 1u;
        else                            hi = mid;
    }
    if (lo == 0) return -1;
    uint32_t i = lo - 1u;
    uint64_t end = (uint64_t)e->bufs[i].start + e->bufs[i].size;
    return ((uint64_t)slot < end) ? (int)i : -1;
}

static int buf_span_of(const dmxe_engine_t *e, dmxe_slot_t slot,
                       dmxe_slot_t *start, uint32_t *count)
{
    int i = buf_index_of_slot(e, slot);
    if (i < 0) return 0;
    *start = e->bufs[i].start;
    *count = e->bufs[i].size;
    return 1;
}

/* The ranges an op actually reads/writes. Most ops use [ptr, ptr+count)
   for every operand. Gather/scatter/effect index through a base buffer:
   the base is a whole universe buffer, not just `count` slots, so the
   dependency unit is the entire allocated buffer (op->count is only the
   selection width). This keeps a scatter to channel 400 ordered after an
   op touching channel 400 even when the selection is 16 wide. */
static uint32_t op_read_ranges(const dmxe_engine_t *e, const op_t *o,
                               dmxe_range_t r[2])
{
    uint32_t n = 0;
    if (o->opcode == OP_END || o->count == 0) return 0;
    if (o->in1 != DMXE_IDX_NONE) {
        r[n].start = o->in1;
        r[n].count = o->count;
        if (o->opcode == OP_GATHER) {
            dmxe_slot_t bs; uint32_t bc;
            if (buf_span_of(e, o->in1, &bs, &bc)) { r[n].start = bs; r[n].count = bc; }
        }
        n++;
    }
    if (o->in2 != DMXE_IDX_NONE) {
        r[n].start = o->in2;
        r[n].count = o->count;
        n++;
    }
    return n;
}

static uint32_t op_write_ranges(const dmxe_engine_t *e, const op_t *o,
                                dmxe_range_t r[1])
{
    if (o->opcode == OP_END || o->count == 0) return 0;
    r[0].start = o->out;
    r[0].count = o->count;
    if (o->opcode == OP_SCATTER || o->opcode == OP_EFFECT) {
        dmxe_slot_t bs; uint32_t bc;
        if (buf_span_of(e, o->out, &bs, &bc)) { r[0].start = bs; r[0].count = bc; }
    }
    return 1;
}

/* End of a range clamped to the live arena (parameter blocks are read
   with op->count by the conservative scheduler, which can overshoot the
   small hidden block at the end of the arena). */
static uint32_t range_end_clamped(const dmxe_engine_t *e, dmxe_range_t r)
{
    uint64_t end = (uint64_t)r.start + r.count;
    if (end > e->arena_used) end = e->arena_used;
    return (uint32_t)end;
}

static inline int idx_range_overlaps(dmxe_slot_t a_start, dmxe_slot_t a_count,
                                      dmxe_slot_t b_start, dmxe_slot_t b_count)
{
    if (a_count == 0 || b_count == 0) return 0;
    uint32_t a_end = (uint32_t)a_start + a_count;
    uint32_t b_end = (uint32_t)b_start + b_count;
    return (a_start < b_end) && (b_start < a_end);
}

static dep_kind_t compute_dep(const op_t *a, const op_t *b)
{
    if (a->opcode == OP_END || b->opcode == OP_END) return DEP_NONE;
    if (a->count == 0 || b->count == 0) return DEP_NONE;

    if (idx_range_overlaps(a->out, a->count, b->out, b->count))
        return DEP_WAW;

    if (b->in1 != DMXE_IDX_NONE &&
        idx_range_overlaps(a->out, a->count, b->in1, b->count))
        return DEP_RAW;

    if (b->in2 != DMXE_IDX_NONE &&
        idx_range_overlaps(a->out, a->count, b->in2, b->count))
        return DEP_RAW;

    if (a->in1 != DMXE_IDX_NONE &&
        idx_range_overlaps(a->in1, a->count, b->out, b->count))
        return DEP_WAR;

    if (a->in2 != DMXE_IDX_NONE &&
        idx_range_overlaps(a->in2, a->count, b->out, b->count))
        return DEP_WAR;

    return DEP_NONE;
}

/* ── In-place Custom Comparator ──────────────────────────────────── */

static int op_cmp(const void *a, const void *b)
{
    const op_t *opA = (const op_t *)a;
    const op_t *opB = (const op_t *)b;

    if (opA->level != opB->level)
        return (opA->level > opB->level) - (opA->level < opB->level);

    if (opA->opcode != opB->opcode)
        return (opA->opcode > opB->opcode) - (opA->opcode < opB->opcode);

    if (opA->out != opB->out)
        return (opA->out > opB->out) - (opA->out < opB->out);

    if (opA->in1 != opB->in1)
        return (opA->in1 > opB->in1) - (opA->in1 < opB->in1);

    return 0;
}

/* ── Zero-Allocation DAG Optimizer ───────────────────────────────── */

/* OOM fallback: the original pairwise level computation, capped at the
   8-bit field. Only used when the scoreboard scratch cannot be
   allocated; normal compiles never take this path. */
static uint32_t dag_sort_fallback(op_t *sorted, uint32_t n)
{
    for (uint32_t i = 0; i < n; i++) sorted[i].level = 0;
    for (uint32_t i = 0; i < n; i++)
        for (uint32_t j = i + 1; j < n; j++)
            if (compute_dep(&sorted[i], &sorted[j]) != DEP_NONE)
                if (sorted[j].level <= sorted[i].level)
                    sorted[j].level = (sorted[i].level < 255)
                                          ? (uint8_t)(sorted[i].level + 1) : 255;
    qsort(sorted, n, sizeof(op_t), op_cmp);
    sorted[n].opcode = OP_END;
    return n;
}

/* Linear-time level assignment with a last-touch scoreboard.
   Every dependency in this engine is an arena-range overlap, so for op i
   it is enough to know the highest level that last wrote each slot
   (RAW/WAW) and the highest level that ever read each slot (WAR):

       level[i] = 1 + max(last_w[reads], last_w[writes], last_r[writes])

   The scoreboard is exact per slot (no buffer granularity), so levels
   are exact for the dependency ranges above. Memory is 2 * max_slot *
   sizeof(DMXE_LEVEL_T); on ESP32 reduce DMXE_LEVEL_T (see the macro at
   the top) and the scratch shrinks with it. */
static uint32_t dag_sort(const dmxe_engine_t *e, op_t *ops, uint32_t n,
                         op_t *sorted)
{
    if (n == 0) return 0;

    if (ops != sorted) {
        memcpy(sorted, ops, n * sizeof(op_t));
    }

    /* Levels are computed in a DMXE_LEVEL_T scratch array (width
       configurable at compile time — see the macro above). The struct
       field is 8-bit and capping at 255 would misorder deep graphs: the
       conservative dmx-range dependencies of gather/scatter chains climb
       ~3 levels per effect, so a 100-effect show already exceeds 255.
       The default uint32_t is unbounded-correct; on memory-constrained
       targets (ESP32) that only run small dags, -DDMXE_LEVEL_T=uint16_t
       (or uint8_t) shrinks the scratch and levels simply cap at the
       type's max. The clamped level is written back into the struct for
       external readers. On OOM we fall back to the capped-255 pairwise
       behavior (correct for graphs with < 255 sequential levels). */
    DMXE_LEVEL_T *level = (DMXE_LEVEL_T *)malloc(n * sizeof(DMXE_LEVEL_T));
    if (!level) return dag_sort_fallback(sorted, n);

    uint32_t max_slot = 0;
    for (uint32_t i = 0; i < n; i++) {
        dmxe_range_t r[2];
        uint32_t nr = op_read_ranges(e, &sorted[i], r);
        for (uint32_t k = 0; k < nr; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            if (end > max_slot) max_slot = end;
        }
        uint32_t nw = op_write_ranges(e, &sorted[i], r);
        for (uint32_t k = 0; k < nw; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            if (end > max_slot) max_slot = end;
        }
    }

    const DMXE_LEVEL_T LEVEL_NONE = (DMXE_LEVEL_T)-1;
    DMXE_LEVEL_T *last_w = NULL, *last_r = NULL;
    if (max_slot) {
        last_w = (DMXE_LEVEL_T *)malloc((size_t)max_slot * sizeof(*last_w));
        last_r = (DMXE_LEVEL_T *)malloc((size_t)max_slot * sizeof(*last_r));
        if (!last_w || !last_r) {
            free(last_w); free(last_r); free(level);
            return dag_sort_fallback(sorted, n);
        }
        memset(last_w, 0xFF, (size_t)max_slot * sizeof(*last_w));
        memset(last_r, 0xFF, (size_t)max_slot * sizeof(*last_r));
    }

    for (uint32_t i = 0; i < n; i++) {
        level[i] = 0;
        const op_t *op = &sorted[i];
        if (op->opcode == OP_END || op->count == 0) continue;

        DMXE_LEVEL_T max_dep = 0;
        int has_dep = 0;

        /* RAW: reads after writes. */
        dmxe_range_t r[2];
        uint32_t nr = op_read_ranges(e, op, r);
        for (uint32_t k = 0; k < nr; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            for (uint32_t s = r[k].start; s < end; s++) {
                DMXE_LEVEL_T v = last_w[s];
                if (v != LEVEL_NONE) {
                    has_dep = 1;
                    if (v > max_dep) max_dep = v;
                }
            }
        }

        /* WAW + WAR: writes after writes/reads. */
        uint32_t nw = op_write_ranges(e, op, r);
        for (uint32_t k = 0; k < nw; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            for (uint32_t s = r[k].start; s < end; s++) {
                DMXE_LEVEL_T v = last_w[s];
                if (v != LEVEL_NONE) {
                    has_dep = 1;
                    if (v > max_dep) max_dep = v;
                }
                v = last_r[s];
                if (v != LEVEL_NONE) {
                    has_dep = 1;
                    if (v > max_dep) max_dep = v;
                }
            }
        }

        if (has_dep) {
            /* Cap at the type's max so a narrower config saturates
               instead of wrapping. */
            level[i] = (max_dep < LEVEL_NONE) ? (DMXE_LEVEL_T)(max_dep + 1)
                                             : LEVEL_NONE;
        }

        /* Publish this op's touches. Reads keep the maximum level ever
           seen; writers are monotonic per slot (WAW), but max is cheap
           and keeps the scoreboard correct for saturated levels too. */
        nr = op_read_ranges(e, op, r);
        for (uint32_t k = 0; k < nr; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            for (uint32_t s = r[k].start; s < end; s++)
                if (last_r[s] == LEVEL_NONE || level[i] > last_r[s])
                    last_r[s] = level[i];
        }
        nw = op_write_ranges(e, op, r);
        for (uint32_t k = 0; k < nw; k++) {
            uint32_t end = range_end_clamped(e, r[k]);
            for (uint32_t s = r[k].start; s < end; s++)
                if (last_w[s] == LEVEL_NONE || level[i] > last_w[s])
                    last_w[s] = level[i];
        }
    }

    free(last_w); free(last_r);

    uint32_t max_level = 0;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t l = level[i];
        if (l > max_level) max_level = l;
        sorted[i].level = (uint8_t)((l < 255) ? l : 255);
    }

    /* Stable counting sort by (unbounded) level, then qsort within each
       level bucket by (opcode, out, in1) — same total order as the old
       single qsort when levels fit in 8 bits, valid for any depth. */
    uint32_t *counts = (uint32_t *)calloc(max_level + 2, sizeof(uint32_t));
    op_t *tmp = (op_t *)malloc(n * sizeof(*tmp));
    if (!counts || !tmp) {
        free(counts); free(tmp); free(level);
        return dag_sort_fallback(sorted, n);
    }

    for (uint32_t i = 0; i < n; i++) counts[level[i] + 1]++;
    for (uint32_t i = 1; i <= max_level + 1; i++) counts[i] += counts[i - 1];
    for (uint32_t i = 0; i < n; i++) tmp[counts[level[i]]++] = sorted[i];

    uint32_t start = 0;
    for (uint32_t b = 0; b <= max_level; b++) {
        uint32_t end = counts[b];
        if (end > start) qsort(tmp + start, end - start, sizeof(*tmp), op_cmp);
        start = end;
    }
    memcpy(sorted, tmp, n * sizeof(*tmp));

    free(counts); free(tmp); free(level);

    sorted[n].opcode = OP_END;

    return n;
}

/* ── Fuse adjacent same-type ops on contiguous memory ────────────── */

static uint32_t fuse_adjacent(op_t *ops, uint32_t n)
{
    if (n <= 1) return n;

    uint32_t write = 0;
    uint32_t read = 0;

    while (read < n) {
        ops[write] = ops[read];
        uint8_t opcode = ops[read].opcode;
        uint32_t fused = 1;

        if (opcode == OP_ADD ||
            opcode == OP_MULT ||
            opcode == OP_MAX ||
            opcode == OP_MIN ||
            opcode == OP_COPY ||
            opcode == OP_CLAMP ||
            opcode == OP_SCALE ||
            opcode == OP_FLOOR_FRAC ||
            opcode == OP_ZERO) {
            while (read + fused < n &&
                   ops[read + fused].opcode == opcode) {
                if (ops[read + fused].in1 == ops[write].in1 + ops[write].count &&
                    ops[read + fused].in2 == ops[write].in2 + ops[write].count &&
                    ops[read + fused].out == ops[write].out + ops[write].count) {
                    ops[write].count += ops[read + fused].count;
                    fused++;
                } else {
                    break;
                }
            }
        }

        write++;
        read += fused;
    }

    return write;
}

/* ── program interpreter ──────────────────────────────────────────── */
/* Generated for both slot widths: the switch body is identical, only the
   op-struct type differs. The public core_tick() dispatches at runtime
   on the width chosen in core_load(). */

#define DMXE_DEFINE_TICK(NAME, OPTYPE)                                        \
static void NAME(core_t *c, uint64_t delta_us, float *arena)                  \
{                                                                             \
    c->time_us += delta_us;                                                   \
    const OPTYPE *__restrict prog = (const OPTYPE *)c->program;               \
    uint32_t prog_len = c->program_len;                                       \
    const float *curves = c->curves;                                          \
    for (uint32_t pc = 0; pc < prog_len; pc++) {                              \
        const OPTYPE *__restrict op = &prog[pc];                              \
        float *__restrict dst = &arena[op->out];                              \
        float *__restrict a   = &arena[op->in1];                              \
        float *__restrict b   = &arena[op->in2];                              \
        switch (op->opcode) {                                                 \
            case OP_END:         return;                                      \
            case OP_COPY:        k_copy(   dst, op->count, a); break;          \
            case OP_ZERO:        k_zero(   dst, op->count); break;              \
            case OP_ADD:         k_add(    dst, op->count, a, b); break;      \
            case OP_MULT:        k_mult(   dst, op->count, a, b); break;      \
            case OP_MAX:         k_max(    dst, op->count, a, b); break;      \
            case OP_MIN:         k_min(    dst, op->count, a, b); break;      \
            case OP_GATHER:      k_gather( dst, op->count, a, b); break;      \
            case OP_SCATTER:     k_scatter(dst, op->count, a, b); break;      \
            case OP_CLAMP:       k_clamp(  dst, op->count, a); break;          \
            case OP_CURVE:       k_curve(  dst, op->count, a, curves, op->curve_id); break; \
            case OP_LERP:        k_lerp(   dst, op->count, a, b, op->arg.f); break; \
            case OP_MAD:         k_mad(    dst, op->count, a, b[0], b[1]); break; \
            case OP_SCALE:       k_scale(  dst, op->count, a, b[0]); break;      \
            case OP_SMOOTH:      k_smooth( dst, op->count, a, b[0]); break;      \
            case OP_MAP_LIMIT:   k_limit(  dst, op->count, a, b[0], b[1]); break; \
            case OP_GAMMA:       k_gamma(  dst, op->count, a, b[0]); break;      \
            case OP_FADE_HSV:    k_hsv(    dst, op->count, a, b, op->arg.f); break; \
            case OP_RGB_TO_RGBW: k_rgbw(   dst, op->count, a); break;            \
            case OP_FLOOR_FRAC:  k_floor_frac(dst, op->count, a); break;         \
            case OP_QUANTIZE_8:  k_q8(     dst, op->count, a); break;            \
            case OP_QUANTIZE_16: k_q16(    dst, op->count, a); break;            \
            case OP_QUANTIZE_24: k_q24(    dst, op->count, a); break;            \
            case OP_CUELIST:     k_cuelist(dst, op->count, a, b,                  \
                                             op->curve_id, c->cuelists); break;  \
            case OP_PROG_OVERRIDE: k_prog_override(dst, op->count, a, b); break; \
            case OP_EFFECT: {                                                   \
                float rate_hz = b[0];                                           \
                float offset  = b[1];                                           \
                float size    = b[2];                                           \
                uint64_t start_us;                                              \
                memcpy(&start_us, &b[3], sizeof(uint64_t));                     \
                k_effect(dst, op->count, a, curves, op->curve_id,               \
                         rate_hz, offset, size, c->time_us, start_us);          \
                break;                                                         \
            }                                                                   \
            case OP_LFO_ADD: {                                                  \
                float rate_hz = b[0];                                           \
                float offset  = b[1];                                           \
                float size    = b[2];                                           \
                uint64_t start_us;                                              \
                memcpy(&start_us, &b[3], sizeof(uint64_t));                     \
                k_lfo_add(dst, op->count, a, curves, op->curve_id,              \
                          rate_hz, offset, size, c->time_us, start_us);         \
                break;                                                         \
            }                                                                   \
            case OP_CUELIST_MAX: k_cuelist_max(dst, op->count, a, b,            \
                                                 op->curve_id, c->cuelists);    \
                break;                                                         \
            case OP_SCALE_Q8:  k_scale_q8(dst, op->count, a, b[0]); break;     \
            case OP_LFO: {                                                       \
                float rate_hz = b[0];                                           \
                float offset  = b[1];                                           \
                float size    = b[2];                                           \
                uint64_t start_us;                                              \
                memcpy(&start_us, &b[3], sizeof(uint64_t));                     \
                k_lfo(dst, op->count, curves, op->curve_id,                     \
                      rate_hz, offset, size, c->time_us, start_us,              \
                      b[6], b[7], b[5] != 0.0f, b[8]);                          \
                break;                                                         \
            }                                                                   \
            default:                                                            \
                break;                                                         \
        }                                                                       \
    }                                                                           \
}

DMXE_DEFINE_TICK(tick16, op16_t)
DMXE_DEFINE_TICK(tick32, op_t)

static void core_tick(core_t *c, uint64_t delta_us, float *arena)
{
    if (c->slot_width == DMXE_SLOT_W16)
        tick16(c, delta_us, arena);
    else
        tick32(c, delta_us, arena);
}

/* ── core lifecycle ────────────────────────────────────────────────── */

static void core_init(core_t *c)
{
    memset(c, 0, sizeof(*c));
#ifndef DMXE_FREERTOS
    atomic_flag_clear((atomic_flag *)&c->lock);
#endif
}

static void core_init_curves(core_t *c)
{
    float (*luts)[DMXE_CURVE_N] = (float (*)[DMXE_CURVE_N])c->curves;
    const float denom = (float)(DMXE_CURVE_N - 1);
    for (unsigned i = 0; i < DMXE_CURVE_N; ++i) {
        float t = (float)i / denom;
        luts[0][i] = t;
        luts[1][i] = t * t * (3.0f - 2.0f * t);
        luts[2][i] = 0.5f - 0.5f * dmxe_cosf(6.283185307179586f * t);
        luts[3][i] = 1.0f - fabsf(2.0f * t - 1.0f);
        luts[4][i] = t;
        luts[5][i] = (t < 0.5f) ? 0.0f : 1.0f;
        /* todo/06 forms — pure f32 arithmetic (parity with ts/dag), only
           curve 6 touches libm and only here at LUT-init time. */
        luts[6][i] = 0.5f + 0.5f * dmxe_cosf(6.283185307179586f * t);
        luts[7][i] = 1.0f - t;
        {
            float t2 = t * t;
            luts[8][i] = t2 * t * (t2 * (6.0f * t - 15.0f) + 10.0f);
        }
        {
            float s = 2.0f * t - 1.0f;
            luts[9][i] = 1.0f - s * s;
        }
    }
}

int core_load(core_t *c, const dmxe_engine_t *e, op_t *prog, uint32_t len)
{
    if (len > DMXE_MAX_PROG) return -1;

    /* Runtime slot-width decision: find the largest arena slot the program
       touches. If it fits in 16 bits, pack into op16_t (16 B);
       otherwise keep the canonical 32-bit form. Gather/scatter/effect
       index through a whole base buffer, so the buffer's END (not just
       base + count) must fit too — otherwise a scatter to channel 400
       would be truncated by 16-bit packing when the selection is 16 wide. */
    uint32_t max_idx = 0;
    for (uint32_t i = 0; i < len; i++) {
        op_t *o = &prog[i];
        uint32_t base = (uint32_t)o->out;
        if (o->in1 != DMXE_IDX_NONE) { uint32_t v = (uint32_t)o->in1; if (v > base) base = v; }
        if (o->in2 != DMXE_IDX_NONE) { uint32_t v = (uint32_t)o->in2; if (v > base) base = v; }
        uint32_t end = base + (uint32_t)o->count;   /* top slot referenced */
        dmxe_slot_t bs; uint32_t bc;
        if (o->opcode == OP_GATHER && o->in1 != DMXE_IDX_NONE &&
            buf_span_of(e, o->in1, &bs, &bc)) {
            uint32_t bend = (uint32_t)bs + bc;
            if (bend > end) end = bend;
        }
        if ((o->opcode == OP_SCATTER || o->opcode == OP_EFFECT) &&
            buf_span_of(e, o->out, &bs, &bc)) {
            uint32_t bend = (uint32_t)bs + bc;
            if (bend > end) end = bend;
        }
        if (end > max_idx) max_idx = end;
    }

    LOCK_ACQUIRE(c);
    if (c->owns_program && c->program) free(c->program);

    if (max_idx <= 0xFFFFu) {
        op16_t *p16 = (op16_t *)malloc(len * sizeof(op16_t));
        for (uint32_t i = 0; i < len; i++) {
            op_t  *o = &prog[i];
            op16_t *d = &p16[i];
            d->opcode   = o->opcode;
            d->level    = o->level;
            d->curve_id = o->curve_id;
            d->flags    = o->flags;
            d->out      = (uint16_t)o->out;
            d->in1      = (uint16_t)o->in1;
            d->in2      = (uint16_t)o->in2;
            d->count    = (uint16_t)o->count;
            d->arg.u32  = o->arg.u32;
        }
        c->program       = p16;
        c->slot_width    = DMXE_SLOT_W16;
        c->owns_program = 1;
    } else {
        c->program       = prog;
        c->slot_width    = DMXE_SLOT_W32;
        c->owns_program = 0;
    }
    c->program_len = len;
    LOCK_RELEASE(c);
    return 0;
}

static void core_cuelist_play(core_t *c, uint32_t id, int loop)
{
    if (id >= DMXE_MAX_CLISTS) return;
    clist_t *cl = &c->cuelists[id];
    cl->playing = 1;
    cl->looping = (uint8_t)loop;
    cl->current_cue = 0;
    cl->trigger_us = c->time_us;
    cl->fade_progress = 0.0f;
}

static void core_cuelist_stop(core_t *c, uint32_t id)
{
    if (id >= DMXE_MAX_CLISTS) return;
    c->cuelists[id].playing = 0;
    c->cuelists[id].fade_progress = 0.0f;
}

static void core_cuelist_go(core_t *c, uint32_t id)
{
    if (id >= DMXE_MAX_CLISTS) return;
    clist_t *cl = &c->cuelists[id];
    cl->trigger_us = c->time_us;
    cl->fade_progress = 0.0f;
    cl->playing = 1;
}

/* ── engine helpers ────────────────────────────────────────────────── */

/* Sticky failure: arena/OOM/load errors mean the graph cannot run as
   built, so dmxe_compile keeps failing loudly. */
static int fail_sticky(dmxe_engine_t *e, const char *msg)
{
    if (e) {
        snprintf(e->error, sizeof(e->error), "%s", msg);
        e->sticky = 1;
    }
    return -1;
}

/* Soft failure: a rejected node-builder argument. Recorded for
   dmxe_error() but does not poison the rest of the graph. */
static int fail_soft(dmxe_engine_t *e, const char *msg)
{
    if (e) snprintf(e->error, sizeof(e->error), "%s", msg);
    return -1;
}

static op_t mkop(uint8_t opcode, dmxe_slot_t out,
                 dmxe_slot_t in1, dmxe_slot_t in2, uint32_t count)
{
    op_t op;
    memset(&op, 0, sizeof(op));
    op.opcode = opcode;
    op.out    = out;
    op.in1    = in1;
    op.in2    = in2;
    op.count  = count;
    return op;
}

static int bad_span(const dmxe_engine_t *e, dmxe_slot_t b, uint32_t span)
{
    /* Absent handles are rejected EVERYWHERE: builders only ever receive
       mandatory operands (optional op inputs are constructed inline via
       mkop, never routed through here). Letting DMXE_IDX_NONE through
       used to mean an unchecked failed dmxe_buf_alloc (DMXE_INVALID_BUF
       == DMXE_IDX_NONE numerically) flowed into buf_write/buf_fill and
       memcpy'd at &arena[0xFFFFFFFF] — a wild write (todo/24). */
    if (b == DMXE_IDX_NONE) return 1;
    return (b >= e->arena_used) || ((uint32_t)b + span > (uint32_t)e->arena_used);
}

static int emit(dmxe_engine_t *e, const op_t *op)
{
    if (e->ops_count == e->ops_capacity) {
        uint32_t ncap = e->ops_capacity ? e->ops_capacity * 2u : 64u;
        op_t *p = (op_t *)realloc(e->ops, (size_t)ncap * sizeof(*p));
        if (!p) return fail_sticky(e, "op queue out of memory");
        e->ops = p;
        e->ops_capacity = ncap;
    }
    e->ops[e->ops_count++] = *op;
    e->is_compiled = 0;
    return 0;
}

/* Allocate a hidden arena block, copy immediates into it, and point the
   op's in2 at it (the interpreter reads scalar params from the arena). */
static int emit_imm(dmxe_engine_t *e, op_t *op,
                    const float *params, uint32_t n_params)
{
    dmxe_buf_t p = dmxe_buf_alloc(e, n_params);
    if (p == DMXE_INVALID_BUF) return -1;   /* error already set */
    memcpy(&e->arena[p], params, (size_t)n_params * sizeof(float));
    op->in2 = p;
    return emit(e, op);
}

/* ── lifecycle ────────────────────────────────────────────────────── */

dmxe_engine_t *dmxe_engine_create(uint32_t arena_size_floats, uint32_t max_ops)
{
    dmxe_engine_t *e = (dmxe_engine_t *)calloc(1, sizeof(*e));
    if (!e) return NULL;

    e->arena = dmxe_alloc(arena_size_floats ? arena_size_floats : 1u);
    if (!e->arena) { free(e); return NULL; }
    e->arena_capacity = arena_size_floats;
    e->bufs_ok = 1;

    e->ops_capacity = max_ops ? max_ops : 64u;
    e->ops = (op_t *)malloc((size_t)e->ops_capacity * sizeof(*e->ops));
    if (!e->ops) { dmxe_free(e->arena); free(e); return NULL; }

    core_init(&e->core);
    core_init_curves(&e->core);

    for (uint32_t i = 0; i < DMXE_MAX_CLISTS; i++)
        e->cl_fade_us[i] = DMXE_DEFAULT_CL_FADE_US;

    return e;
}

void dmxe_engine_destroy(dmxe_engine_t *e)
{
    if (!e) return;
    if (e->staging_borrowed) free(e->staging);
    if (e->core.owns_program && e->core.program) free(e->core.program);
    free(e->bufs);
    free(e->ops);
    dmxe_free(e->arena);
    free(e);
}

/* ── buffers ──────────────────────────────────────────────────────── */

/* Grow the arena geometrically so `padded` more floats fit. Compile-
   time only (never per tick); keeps the caller's arena-size estimate
   advisory rather than load-bearing. Aligned alloc + copy + free —
   growth is rare enough that a portable realloc beats keeping
   posix_memalign's pointer. INVALIDATES every raw float* previously
   taken from dmxe_buf_ptr()/dmxe_buf_read(). Returns 0 on success; on
   failure the engine state is untouched and the caller reports
   "arena exhausted". */
static int arena_grow(dmxe_engine_t *e, uint32_t padded)
{
    uint64_t need = (uint64_t)e->arena_used + padded;
    if (need > (uint64_t)DMXE_IDX_NONE) return -1;   /* keep sentinel reserved */
    uint64_t ncap = e->arena_capacity ? e->arena_capacity : 1u;
    while (ncap < need) ncap *= 2u;                  /* geometric doubling */
    if (ncap > (uint64_t)DMXE_IDX_NONE) ncap = (uint64_t)DMXE_IDX_NONE;
    float *p = dmxe_alloc((uint32_t)ncap);
    if (!p) return -1;
    memcpy(p, e->arena, (size_t)e->arena_used * sizeof(float));
    dmxe_free(e->arena);
    e->arena = p;
    e->arena_capacity = (uint32_t)ncap;
    return 0;
}

dmxe_buf_t dmxe_buf_alloc(dmxe_engine_t *e, uint32_t count)
{
    if (!e) return DMXE_INVALID_BUF;
    uint32_t padded = (count + (DMXE_BUF_ALIGN - 1u)) & ~(DMXE_BUF_ALIGN - 1u);
    if (padded == 0) padded = DMXE_BUF_ALIGN;
    if (padded < count) {                    /* padded computation wrapped */
        fail_sticky(e, "arena exhausted");
        return DMXE_INVALID_BUF;
    }
    if ((uint64_t)e->arena_used + padded > (uint64_t)DMXE_IDX_NONE ||
        e->arena_used + padded > e->arena_capacity) {
        if (arena_grow(e, padded) != 0) {
            fail_sticky(e, "arena exhausted");
            return DMXE_INVALID_BUF;
        }
    }
    dmxe_buf_t handle = e->arena_used;
    e->arena_used += padded;

    /* Record the span for the optimizer. A failed realloc only disables
       the span-based optimizations (bufs_ok = 0); the arena allocation
       itself stays valid. */
    if (e->bufs_ok) {
        if (e->n_bufs == e->cap_bufs) {
            uint32_t ncap = e->cap_bufs ? e->cap_bufs * 2u : 32u;
            dmxe_buf_span_t *nb = (dmxe_buf_span_t *)
                realloc(e->bufs, (size_t)ncap * sizeof(*nb));
            if (!nb) {
                e->bufs_ok = 0;
            } else {
                e->bufs = nb;
                e->cap_bufs = ncap;
            }
        }
        if (e->bufs_ok) {
            e->bufs[e->n_bufs].start = handle;
            e->bufs[e->n_bufs].size  = padded;
            e->n_bufs++;
        }
    }
    return handle;
}

int dmxe_buf_write(dmxe_engine_t *e, dmxe_buf_t buf, const float *data, uint32_t count)
{
    if (!e || !data || bad_span(e, buf, count))
        return fail_soft(e, "buf_write out of range");
    memcpy(&e->arena[buf], data, (size_t)count * sizeof(float));
    return 0;
}

int dmxe_buf_fill(dmxe_engine_t *e, dmxe_buf_t buf, float value, uint32_t count)
{
    if (!e || bad_span(e, buf, count))
        return fail_soft(e, "buf_fill out of range");
    for (uint32_t k = 0; k < count; k++)
        e->arena[(uint32_t)buf + k] = value;
    return 0;
}

const float *dmxe_buf_read(const dmxe_engine_t *e, dmxe_buf_t buf)
{
    if (!e || buf == DMXE_INVALID_BUF || buf >= e->arena_used) return NULL;
    return &e->arena[buf];
}

float *dmxe_buf_ptr(dmxe_engine_t *e, dmxe_buf_t buf)
{
    if (!e || buf == DMXE_INVALID_BUF || buf >= e->arena_used) return NULL;
    return &e->arena[buf];
}

/* ── node builders ────────────────────────────────────────────────── */

static int node_unary(dmxe_engine_t *e, uint8_t opcode,
                      dmxe_buf_t dst, dmxe_buf_t src, uint32_t count,
                      uint32_t dst_span)
{
    if (!e) return -1;
    if (bad_span(e, dst, dst_span) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(opcode, dst, src, DMXE_IDX_NONE, count);
    return emit(e, &op);
}

static int node_binop(dmxe_engine_t *e, uint8_t opcode,
                      dmxe_buf_t dst, dmxe_buf_t a, dmxe_buf_t b, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, a, count) || bad_span(e, b, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(opcode, dst, a, b, count);
    return emit(e, &op);
}

int dmxe_node_zero(dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count)) return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_ZERO, dst, DMXE_IDX_NONE, DMXE_IDX_NONE, count);
    return emit(e, &op);
}

int dmxe_node_copy(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_COPY, dst, src, count, count); }

int dmxe_node_add(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count)
{ return node_binop(e, OP_ADD, dst, in1, in2, count); }

int dmxe_node_mult(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count)
{ return node_binop(e, OP_MULT, dst, in1, in2, count); }

int dmxe_node_max(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count)
{ return node_binop(e, OP_MAX, dst, in1, in2, count); }

int dmxe_node_min(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t in1, dmxe_buf_t in2, uint32_t count)
{ return node_binop(e, OP_MIN, dst, in1, in2, count); }

int dmxe_node_clamp(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_CLAMP, dst, src, count, count); }

int dmxe_node_floor_frac(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_FLOOR_FRAC, dst, src, count, count); }

int dmxe_node_scale(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, dmxe_buf_t k_buf, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, src, count) || bad_span(e, k_buf, 1))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_SCALE, dst, src, k_buf, count);
    return emit(e, &op);
}

int dmxe_node_scale_imm(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float k, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_SCALE, dst, src, DMXE_IDX_NONE, count);
    return emit_imm(e, &op, &k, 1);
}

int dmxe_node_smooth(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t target, dmxe_buf_t alpha_buf, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, target, count) || bad_span(e, alpha_buf, 1))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_SMOOTH, dst, target, alpha_buf, count);
    return emit(e, &op);
}

int dmxe_node_mad(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float mul, float add, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    float params[2] = { mul, add };
    op_t op = mkop(OP_MAD, dst, src, DMXE_IDX_NONE, count);
    return emit_imm(e, &op, params, 2);
}

int dmxe_node_map_limit(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float min_v, float max_v, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    float params[2] = { min_v, max_v };
    op_t op = mkop(OP_MAP_LIMIT, dst, src, DMXE_IDX_NONE, count);
    return emit_imm(e, &op, params, 2);
}

int dmxe_node_gamma(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, float gamma, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_GAMMA, dst, src, DMXE_IDX_NONE, count);
    return emit_imm(e, &op, &gamma, 1);
}

int dmxe_node_curve(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count, uint8_t curve_id)
{
    if (!e) return -1;
    if (curve_id >= DMXE_N_CURVES) return fail_soft(e, "bad curve id");
    if (bad_span(e, dst, count) || bad_span(e, src, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_CURVE, dst, src, DMXE_IDX_NONE, count);
    op.curve_id = curve_id;
    return emit(e, &op);
}

int dmxe_node_lerp(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t a, dmxe_buf_t b, uint32_t count, float t)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, a, count) || bad_span(e, b, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_LERP, dst, a, b, count);
    op.arg.f = t;
    return emit(e, &op);
}

int dmxe_node_lfo_buf(dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count,
                         uint8_t curve_id, float rate_hz, float offset, float size,
                         int bounce, float swing, float seed, float pwm_width,
                         dmxe_buf_t param_buf)
{
    if (!e) return -1;
    if (curve_id >= DMXE_N_FORMS) return fail_soft(e, "bad curve id");
    if (bad_span(e, dst, count)) return fail_soft(e, "buffer out of range");
    if (bad_span(e, param_buf, 9)) return fail_soft(e, "param buffer out of range");

    /* 9-float parameter block: rate, offset, size, start_us (8 B), bounce,
       swing, seed, pwm_width — everything but start_us is live-rewritable. */
    e->arena[(uint32_t)param_buf + 0] = rate_hz;
    e->arena[(uint32_t)param_buf + 1] = offset;
    e->arena[(uint32_t)param_buf + 2] = size;
    uint64_t start_us = e->core.time_us;
    memcpy(&e->arena[(uint32_t)param_buf + 3], &start_us, sizeof(uint64_t));
    e->arena[(uint32_t)param_buf + 5] = bounce ? 1.0f : 0.0f;
    e->arena[(uint32_t)param_buf + 6] = swing;
    e->arena[(uint32_t)param_buf + 7] = seed;
    e->arena[(uint32_t)param_buf + 8] = pwm_width;

    op_t op = mkop(OP_LFO, dst, DMXE_IDX_NONE, param_buf, count);
    op.curve_id = curve_id;
    return emit(e, &op);
}

int dmxe_node_lfo(dmxe_engine_t *e, dmxe_buf_t dst, uint32_t count,
                  uint8_t curve_id, float rate_hz, float offset, float size)
{
    if (!e) return -1;
    if (curve_id >= DMXE_N_FORMS) return fail_soft(e, "bad curve id");
    if (bad_span(e, dst, count)) return fail_soft(e, "buffer out of range");

    /* Hidden 9-float parameter block (caller can't reach it). */
    dmxe_buf_t p = dmxe_buf_alloc(e, 9);
    if (p == DMXE_INVALID_BUF) return -1;
    return dmxe_node_lfo_buf(e, dst, count, curve_id, rate_hz, offset, size, 0, 0.0f, 0.0f, 0.5f, p);
}

int dmxe_node_gather(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t base, dmxe_buf_t idx, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, idx, count) || bad_span(e, base, 0))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_GATHER, dst, base, idx, count);
    return emit(e, &op);
}

int dmxe_node_scatter(dmxe_engine_t *e, dmxe_buf_t dst_base, dmxe_buf_t values, dmxe_buf_t idx, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, values, count) || bad_span(e, idx, count) || bad_span(e, dst_base, 0))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_SCATTER, dst_base, values, idx, count);
    return emit(e, &op);
}

int dmxe_node_fade_hsv(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from, dmxe_buf_t to, uint32_t count, float t)
{
    if (!e) return -1;
    uint32_t span = (uint32_t)count * 3u;
    if (bad_span(e, dst, span) || bad_span(e, from, span) || bad_span(e, to, span))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_FADE_HSV, dst, from, to, count);
    op.arg.f = t;
    return emit(e, &op);
}

int dmxe_node_rgb_to_rgbw(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, (uint32_t)count * 4u) || bad_span(e, src, (uint32_t)count * 3u))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_RGB_TO_RGBW, dst, src, DMXE_IDX_NONE, count);
    return emit(e, &op);
}

int dmxe_node_cuelist(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from, dmxe_buf_t to, uint32_t count, uint8_t cl_id)
{
    if (!e) return -1;
    if (cl_id >= DMXE_MAX_CLISTS) return fail_soft(e, "bad cuelist id");
    if (bad_span(e, dst, count) || bad_span(e, from, count) || bad_span(e, to, count))
        return fail_soft(e, "buffer out of range");
    /* operand order: in1 = to_vals, in2 = from_vals, curve_id = cl id. */
    op_t op = mkop(OP_CUELIST, dst, to, from, count);
    op.curve_id = cl_id;
    return emit(e, &op);
}

int dmxe_node_quantize_8(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_QUANTIZE_8, dst, src, count, count); }

int dmxe_node_quantize_16(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_QUANTIZE_16, dst, src, count, (uint32_t)count * 2u); }

int dmxe_node_quantize_24(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t src, uint32_t count)
{ return node_unary(e, OP_QUANTIZE_24, dst, src, count, (uint32_t)count * 3u); }

/* ── Fused node builders ──────────────────────────────────────────── */

int dmxe_node_effect(dmxe_engine_t *e, dmxe_buf_t dst_base, dmxe_buf_t idx,
                     uint32_t count, uint8_t curve_id,
                     float rate_hz, float offset, float size)
{
    if (!e) return -1;
    if (curve_id >= DMXE_N_CURVES) return fail_soft(e, "bad curve id");
    if (bad_span(e, dst_base, 0) || bad_span(e, idx, count))
        return fail_soft(e, "buffer out of range");

    /* Hidden 5-float parameter block (same layout as dmxe_node_lfo). */
    dmxe_buf_t p = dmxe_buf_alloc(e, 5);
    if (p == DMXE_INVALID_BUF) return -1;
    e->arena[(uint32_t)p + 0] = rate_hz;
    e->arena[(uint32_t)p + 1] = offset;
    e->arena[(uint32_t)p + 2] = size;
    uint64_t start_us = e->core.time_us;
    memcpy(&e->arena[(uint32_t)p + 3], &start_us, sizeof(uint64_t));

    op_t op = mkop(OP_EFFECT, dst_base, idx, p, count);
    op.curve_id = curve_id;
    return emit(e, &op);
}

int dmxe_node_lfo_add(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t base,
                      uint32_t count, uint8_t curve_id,
                      float rate_hz, float offset, float size)
{
    if (!e) return -1;
    if (curve_id >= DMXE_N_CURVES) return fail_soft(e, "bad curve id");
    if (bad_span(e, dst, count) || bad_span(e, base, count))
        return fail_soft(e, "buffer out of range");

    dmxe_buf_t p = dmxe_buf_alloc(e, 5);
    if (p == DMXE_INVALID_BUF) return -1;
    e->arena[(uint32_t)p + 0] = rate_hz;
    e->arena[(uint32_t)p + 1] = offset;
    e->arena[(uint32_t)p + 2] = size;
    uint64_t start_us = e->core.time_us;
    memcpy(&e->arena[(uint32_t)p + 3], &start_us, sizeof(uint64_t));

    op_t op = mkop(OP_LFO_ADD, dst, base, p, count);
    op.curve_id = curve_id;
    return emit(e, &op);
}

int dmxe_node_cuelist_max(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t from,
                          dmxe_buf_t to, uint32_t count, uint8_t cl_id)
{
    if (!e) return -1;
    if (cl_id >= DMXE_MAX_CLISTS) return fail_soft(e, "bad cuelist id");
    if (bad_span(e, dst, count) || bad_span(e, from, count) || bad_span(e, to, count))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_CUELIST_MAX, dst, to, from, count);
    op.curve_id = cl_id;
    return emit(e, &op);
}

int dmxe_node_prog_override(dmxe_engine_t *e, dmxe_buf_t dst, dmxe_buf_t cov,
                            dmxe_buf_t val, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, dst, count) || bad_span(e, cov, count) || bad_span(e, val, count))
        return fail_soft(e, "buffer out of range");

    /* in1 = coverage mask, in2 = values; dst is overwritten in place. */
    op_t op = mkop(OP_PROG_OVERRIDE, dst, cov, val, count);
    return emit(e, &op);
}

int dmxe_node_scale_quantize_8(dmxe_engine_t *e, dmxe_buf_t wire, dmxe_buf_t src,
                               dmxe_buf_t gm_buf, uint32_t count)
{
    if (!e) return -1;
    if (bad_span(e, wire, count) || bad_span(e, src, count) || bad_span(e, gm_buf, 1))
        return fail_soft(e, "buffer out of range");
    op_t op = mkop(OP_SCALE_Q8, wire, src, gm_buf, count);
    return emit(e, &op);
}

/* ── Chain fusion ────────────────────────────────────────────────────
   Rewrites popular chains into the fused opcodes of the core:

     gather(g,dmx,idx) + lfo(l,_,p) + add(g,g,l) + scatter(dmx,g,idx)
         → OP_EFFECT (one pass, scratch g/l disappear)
     lfo(l,_,p) + add(dst,base,l)                  → OP_LFO_ADD
     cuelist(scr,to,from,cl) + max(dst,dst,scr)    → OP_CUELIST_MAX
     scale(x,src,gm) + quantize8(wire,x)           → OP_SCALE_Q8

   Runs on the DAG-sorted program (dependency level order), so the fused
   op replaces the chain's LAST op (scatter / max / quantize8 / add) —
   same reads and writes at that position, plus the chain-private scratch
   buffers (g, l, scr, scaled intermediate) which are verified unused
   elsewhere. Fused kernels accumulate in f64; post-quantize wire bytes
   match the unfused chains within 1 LSB. In-place compaction; returns the
   new length (== n unchanged when fusion is not possible / on OOM).

   Producer searches use a per-pass hash table keyed by the exact chain
   fields (role, out, count, in1, in2) instead of backward scans, and
   scratch privacy is checked against per-buffer read/write refcounts
   instead of rescanning all n ops. Both passes are amortized O(n). */

static int op_reads(const op_t *o, dmxe_slot_t start, dmxe_slot_t count)
{
    if (count == 0) return 0;
    if (o->in1 != DMXE_IDX_NONE &&
        o->in1 < start + count && start < o->in1 + o->count) return 1;
    if (o->in2 != DMXE_IDX_NONE &&
        o->in2 < start + count && start < o->in2 + o->count) return 1;
    return 0;
}

static int op_writes(const op_t *o, dmxe_slot_t start, dmxe_slot_t count)
{
    if (count == 0) return 0;
    return o->out < start + count && start < o->out + o->count;
}

/* Exact fallback used when the span/refcount tables are unavailable. */
static int scratch_private_scan(const op_t *ops, uint32_t n,
                                dmxe_slot_t start, dmxe_slot_t count,
                                const uint32_t *skip, uint32_t nskip)
{
    for (uint32_t i = 0; i < n; i++) {
        uint32_t j;
        for (j = 0; j < nskip; j++) if (skip[j] == i) break;
        if (j < nskip) continue;
        if (op_reads(&ops[i], start, count) || op_writes(&ops[i], start, count))
            return 0;
    }
    return 1;
}

/* ── Per-buffer touch refcounts (scratch privacy) ─────────────────── */

/* Increment counts[bi] once for every buffer the range touches. */
static void count_range_buffers(const dmxe_engine_t *e, dmxe_range_t r,
                                uint32_t *counts)
{
    uint32_t end = range_end_clamped(e, r);
    if (r.start >= end) return;
    int bi = buf_index_of_slot(e, r.start);
    if (bi < 0) return;
    for (; bi < (int)e->n_bufs; bi++) {
        uint64_t bstart = e->bufs[bi].start;
        uint64_t bend   = bstart + e->bufs[bi].size;
        if (bstart >= end) break;
        if (bend <= r.start) continue;
        counts[bi]++;
    }
}

static int build_touch_counts(const dmxe_engine_t *e, const op_t *ops,
                              uint32_t n, uint32_t **rc_out, uint32_t **wc_out)
{
    if (!e || !e->bufs_ok || e->n_bufs == 0) return 0;
    uint32_t *rc = (uint32_t *)calloc(e->n_bufs, sizeof(*rc));
    uint32_t *wc = (uint32_t *)calloc(e->n_bufs, sizeof(*wc));
    if (!rc || !wc) { free(rc); free(wc); return 0; }

    for (uint32_t i = 0; i < n; i++) {
        dmxe_range_t r[2];
        uint32_t nr = op_read_ranges(e, &ops[i], r);
        for (uint32_t k = 0; k < nr; k++) count_range_buffers(e, r[k], rc);
        uint32_t nw = op_write_ranges(e, &ops[i], r);
        for (uint32_t k = 0; k < nw; k++) count_range_buffers(e, r[k], wc);
    }
    *rc_out = rc;
    *wc_out = wc;
    return 1;
}

static int range_touches_buffer(const dmxe_engine_t *e, dmxe_range_t r, int bi)
{
    uint32_t end = range_end_clamped(e, r);
    if (r.start >= end) return 0;
    uint64_t bstart = e->bufs[bi].start;
    uint64_t bend   = bstart + e->bufs[bi].size;
    return (uint64_t)r.start < bend && bstart < end;
}

/* Add the skipped ops' touches on buffer bi to *sr / *sw. */
static void count_skip_buffer(const dmxe_engine_t *e, const op_t *ops,
                              const uint32_t *skip, uint32_t nskip, int bi,
                              uint32_t *sr, uint32_t *sw)
{
    for (uint32_t j = 0; j < nskip; j++) {
        const op_t *o = &ops[skip[j]];
        dmxe_range_t r[2];
        uint32_t nr = op_read_ranges(e, o, r);
        for (uint32_t k = 0; k < nr; k++)
            if (range_touches_buffer(e, r[k], bi)) (*sr)++;
        uint32_t nw = op_write_ranges(e, o, r);
        for (uint32_t k = 0; k < nw; k++)
            if (range_touches_buffer(e, r[k], bi)) (*sw)++;
    }
}

/* True when no op other than the `skip` indices touches
   [start, start+count). Buffer-level refcounts make this O(1) for the
   common case where the scratch buffer is dedicated to the chain; when
   a buffer is shared by disjoint subranges the check is conservative
   (it may decline a fusion, never accept an unsafe one). */
static int scratch_private_buf(const dmxe_engine_t *e, const op_t *ops,
                               uint32_t n, dmxe_slot_t start,
                               dmxe_slot_t count, const uint32_t *skip,
                               uint32_t nskip, const uint32_t *rc,
                               const uint32_t *wc)
{
    if (count == 0) return 1;
    uint64_t end64 = (uint64_t)start + count;
    uint32_t end = (end64 > e->arena_used) ? e->arena_used : (uint32_t)end64;
    if (start >= end) return 1;

    int bi = buf_index_of_slot(e, start);
    if (bi < 0) return scratch_private_scan(ops, n, start, count, skip, nskip);

    for (; bi < (int)e->n_bufs; bi++) {
        uint64_t bstart = e->bufs[bi].start;
        uint64_t bend   = bstart + e->bufs[bi].size;
        if (bstart >= end) break;
        if (bend <= start) continue;

        uint32_t sr = 0, sw = 0;
        count_skip_buffer(e, ops, skip, nskip, bi, &sr, &sw);
        if (rc[bi] != sr || wc[bi] != sw) return 0;
    }
    return 1;
}

/* ── Producer table (O(1) chain-producer lookups) ────────────────── */

enum {
    PROD_NONE = 0,
    PROD_ADD,
    PROD_GATHER,
    PROD_LFO,
    PROD_CUELIST,
    PROD_SCALE,
};

typedef struct {
    int32_t *heads;   /* hash buckets -> newest op index in the chain */
    int32_t *next;    /* per-op chain link */
    uint32_t mask;
} prod_tab_t;

static uint8_t prod_role(const op_t *o)
{
    switch (o->opcode) {
    case OP_ADD:     return PROD_ADD;
    case OP_GATHER:  return PROD_GATHER;
    case OP_LFO:     return (o->curve_id < DMXE_N_CURVES) ? PROD_LFO : PROD_NONE;
    case OP_CUELIST: return PROD_CUELIST;
    case OP_SCALE:   return PROD_SCALE;
    default:         return PROD_NONE;
    }
}

/* Fields that identify a producer for a role. Irrelevant fields are 0
   so insertion and lookup hash exactly the same key. */
static void prod_key(const op_t *o, uint8_t role, dmxe_slot_t *out,
                     uint32_t *count, dmxe_slot_t *in1, dmxe_slot_t *in2)
{
    *out = o->out;
    *count = o->count;
    *in1 = 0;
    *in2 = 0;
    if (role == PROD_ADD || role == PROD_GATHER) *in1 = o->in1;
    if (role == PROD_GATHER) *in2 = o->in2;
}

static inline uint64_t mix64(uint64_t x)
{
    x ^= x >> 30; x *= 0xBF58476D1CE4E5B9ull;
    x ^= x >> 27; x *= 0x94D049BB133111EBull;
    x ^= x >> 31;
    return x;
}

static uint32_t prod_hash(uint8_t role, dmxe_slot_t out, uint32_t count,
                          dmxe_slot_t in1, dmxe_slot_t in2)
{
    uint64_t h = 0x9E3779B97F4A7C15ull ^ role;
    h = mix64(h ^ out);
    h = mix64(h ^ count);
    h = mix64(h ^ in1);
    h = mix64(h ^ in2);
    return (uint32_t)h;
}

static int prod_tab_init(prod_tab_t *t, uint32_t n)
{
    uint32_t size = 16;
    while (size < n * 2u) size <<= 1;
    t->heads = (int32_t *)malloc((size_t)size * sizeof(*t->heads));
    t->next  = (int32_t *)malloc((size_t)(n ? n : 1u) * sizeof(*t->next));
    if (!t->heads || !t->next) {
        free(t->heads); free(t->next);
        t->heads = NULL; t->next = NULL;
        return 0;
    }
    t->mask = size - 1u;
    memset(t->heads, 0xFF, (size_t)size * sizeof(*t->heads));
    return 1;
}

static void prod_tab_reset(prod_tab_t *t)
{
    memset(t->heads, 0xFF, (size_t)(t->mask + 1u) * sizeof(*t->heads));
}

static void prod_tab_free(prod_tab_t *t)
{
    free(t->heads); free(t->next);
    t->heads = NULL; t->next = NULL;
}

static void prod_insert(prod_tab_t *t, const op_t *ops, uint32_t i)
{
    uint8_t role = prod_role(&ops[i]);
    if (role == PROD_NONE) return;
    dmxe_slot_t out, in1, in2;
    uint32_t count;
    prod_key(&ops[i], role, &out, &count, &in1, &in2);
    uint32_t h = prod_hash(role, out, count, in1, in2) & t->mask;
    t->next[i] = t->heads[h];
    t->heads[h] = (int32_t)i;
}

/* Newest unused producer with the exact key and index < limit. Used
   entries are unlinked as they are encountered (each op is unlinked at
   most once per pass, so the total walk is amortized O(n)). */
static int32_t prod_find(prod_tab_t *t, const op_t *ops, const uint8_t *used,
                         uint8_t role, dmxe_slot_t out, uint32_t count,
                         dmxe_slot_t in1, dmxe_slot_t in2, uint32_t limit)
{
    uint32_t h = prod_hash(role, out, count, in1, in2) & t->mask;
    int32_t prev = -1;
    int32_t cur = t->heads[h];
    while (cur >= 0) {
        int32_t nxt = t->next[cur];
        if (used[cur]) {
            if (prev < 0) t->heads[h] = nxt;
            else          t->next[prev] = nxt;
            cur = nxt;
            continue;
        }
        if ((uint32_t)cur < limit) {
            const op_t *o = &ops[cur];
            uint8_t r = prod_role(o);
            if (r == role) {
                dmxe_slot_t oo, oi1, oi2;
                uint32_t oc;
                prod_key(o, r, &oo, &oc, &oi1, &oi2);
                if (oo == out && oc == count && oi1 == in1 && oi2 == in2)
                    return cur;
            }
        }
        prev = cur;
        cur = nxt;
    }
    return -1;
}

/* ── Per-slot last-touch index (quantize fusion safety) ──────────── */

#define FUSE_BLOCK 64u

static uint32_t range_max_u32(const uint32_t *v, const uint32_t *bmax,
                              uint32_t start, uint32_t count, uint32_t limit)
{
    if (count == 0) return 0;
    uint64_t end64 = (uint64_t)start + count;
    uint32_t end = (end64 > limit) ? limit : (uint32_t)end64;
    if (start >= end) return 0;

    uint32_t mx = 0, s = start;
    while (s < end && (s & (FUSE_BLOCK - 1u))) {
        if (v[s] > mx) mx = v[s];
        s++;
    }
    while (s + FUSE_BLOCK <= end) {
        uint32_t b = bmax[s / FUSE_BLOCK];
        if (b > mx) mx = b;
        s += FUSE_BLOCK;
    }
    while (s < end) {
        if (v[s] > mx) mx = v[s];
        s++;
    }
    return mx;
}

static void build_block_max(const uint32_t *v, uint32_t *bmax,
                            uint32_t n, uint32_t blocks)
{
    for (uint32_t b = 0; b < blocks; b++) {
        uint32_t lo = b * FUSE_BLOCK;
        uint32_t hi = lo + FUSE_BLOCK;
        if (hi > n) hi = n;
        uint32_t mx = 0;
        for (uint32_t s = lo; s < hi; s++)
            if (v[s] > mx) mx = v[s];
        bmax[b] = mx;
    }
}

static uint32_t fuse_chains(dmxe_engine_t *e, op_t *ops, uint32_t n)
{
    if (n == 0) return 0;

    uint8_t  *used   = (uint8_t  *)calloc(n, 1);
    int32_t  *anchor = (int32_t  *)malloc((size_t)n * sizeof(*anchor));
    op_t *fused_ops = (op_t *)malloc((size_t)n * sizeof(*fused_ops));
    if (!used || !anchor || !fused_ops) {
        free(used); free(anchor); free(fused_ops);
        return n;                              /* no fusion on OOM */
    }
    for (uint32_t i = 0; i < n; i++) anchor[i] = -1;

    prod_tab_t tab;
    if (!prod_tab_init(&tab, n)) {
        free(used); free(anchor); free(fused_ops);
        return n;
    }

    uint32_t *rc = NULL, *wc = NULL;
    int have_counts = build_touch_counts(e, ops, n, &rc, &wc);

    /* Per-slot op indices for the quantize safety window. last_touch is
       the final toucher of each slot (precomputed); last_write is
       maintained while pass 2 advances. Index 0 doubles as "none",
       which is fine because all checks are strict > comparisons. */
    uint32_t U = e->arena_used;
    uint32_t blocks = (U + FUSE_BLOCK - 1u) / FUSE_BLOCK;
    uint32_t *last_touch = NULL, *touch_bmax = NULL;
    uint32_t *last_write = NULL, *write_bmax = NULL;
    if (U) {
        last_touch = (uint32_t *)calloc(U, sizeof(*last_touch));
        touch_bmax = (uint32_t *)calloc(blocks ? blocks : 1u, sizeof(*touch_bmax));
        last_write = (uint32_t *)calloc(U, sizeof(*last_write));
        write_bmax = (uint32_t *)calloc(blocks ? blocks : 1u, sizeof(*write_bmax));
        if (!last_touch || !touch_bmax || !last_write || !write_bmax) {
            free(last_touch); free(touch_bmax);
            free(last_write); free(write_bmax);
            last_touch = touch_bmax = last_write = write_bmax = NULL;
        }
    }
    if (last_touch) {
        for (uint32_t i = 0; i < n; i++) {
            dmxe_range_t r[2];
            uint32_t nr = op_read_ranges(e, &ops[i], r);
            for (uint32_t k = 0; k < nr; k++) {
                uint32_t end = range_end_clamped(e, r[k]);
                for (uint32_t s = r[k].start; s < end; s++) last_touch[s] = i;
            }
            uint32_t nw = op_write_ranges(e, &ops[i], r);
            for (uint32_t k = 0; k < nw; k++) {
                uint32_t end = range_end_clamped(e, r[k]);
                for (uint32_t s = r[k].start; s < end; s++) last_touch[s] = i;
            }
        }
        build_block_max(last_touch, touch_bmax, U, blocks);
    }

    uint32_t nfused = 0;

    /* Pass 1 — effect cycles (anchored at the scatter; must run before
       lfo_add so a chain add isn't half-fused). */
    prod_tab_reset(&tab);
    for (uint32_t i = 0; i < n; i++) {
        const op_t *s = &ops[i];
        if (!used[i] && s->opcode == OP_SCATTER) {
            dmxe_slot_t c = s->count;

            /* add(g, g, l) */
            int32_t ai = prod_find(&tab, ops, used, PROD_ADD,
                                   s->in1, c, s->in1, 0, i);
            if (ai >= 0) {
                const op_t *add = &ops[ai];
                dmxe_slot_t l = add->in2;

                /* gather(g, dmx, idx) */
                int32_t gi = prod_find(&tab, ops, used, PROD_GATHER,
                                       s->in1, c, s->out, s->in2, (uint32_t)ai);
                if (gi >= 0) {
                    /* lfo(l, _, params) — LUT forms only: the fused
                       kernels have no procedural sampling. */
                    int32_t li = prod_find(&tab, ops, used, PROD_LFO,
                                           l, c, 0, 0, (uint32_t)ai);
                    if (li >= 0) {
                        const op_t *lfo = &ops[li];
                        uint32_t skip[4] = { (uint32_t)gi, (uint32_t)li,
                                             (uint32_t)ai, i };
                        int ok = have_counts
                            ? (scratch_private_buf(e, ops, n, s->in1, c, skip, 4, rc, wc) &&
                               scratch_private_buf(e, ops, n, l, c, skip, 4, rc, wc))
                            : (scratch_private_scan(ops, n, s->in1, c, skip, 4) &&
                               scratch_private_scan(ops, n, l, c, skip, 4));
                        if (ok) {
                            op_t f;
                            memset(&f, 0, sizeof(f));
                            f.opcode = OP_EFFECT;
                            f.out = s->out; f.in1 = s->in2; f.in2 = lfo->in2;
                            f.count = c;
                            f.curve_id = lfo->curve_id;
                            fused_ops[nfused++] = f;
                            anchor[i] = (int32_t)(nfused - 1);
                            used[gi] = used[li] = used[ai] = used[i] = 1;
                        }
                    }
                }
            }
        }
        prod_insert(&tab, ops, i);
    }

    /* Pass 2 — cuelist+max, scale+quantize8, lfo+add. */
    prod_tab_reset(&tab);
    for (uint32_t i = 0; i < n; i++) {
        if (!used[i]) {
            const op_t *o = &ops[i];
            dmxe_slot_t c = o->count;
            int fused_here = 0;

            if (o->opcode == OP_MAX) {
                int32_t ci = prod_find(&tab, ops, used, PROD_CUELIST,
                                       o->in2, c, 0, 0, i);
                if (ci >= 0) {
                    const op_t *cl = &ops[ci];
                    uint32_t skip[2] = { (uint32_t)ci, i };
                    int ok = have_counts
                        ? scratch_private_buf(e, ops, n, cl->out, c, skip, 2, rc, wc)
                        : scratch_private_scan(ops, n, cl->out, c, skip, 2);
                    if (ok) {
                        op_t f;
                        memset(&f, 0, sizeof(f));
                        f.opcode = OP_CUELIST_MAX;
                        f.out = o->out; f.in1 = cl->in1; f.in2 = cl->in2;
                        f.count = c; f.curve_id = cl->curve_id;
                        fused_ops[nfused++] = f;
                        anchor[i] = (int32_t)(nfused - 1);
                        used[ci] = used[i] = 1;
                        fused_here = 1;
                    }
                }
            }

            if (!fused_here && o->opcode == OP_QUANTIZE_8) {
                int32_t si = prod_find(&tab, ops, used, PROD_SCALE,
                                       o->in1, c, 0, 0, i);
                if (si >= 0) {
                    const op_t *sc = &ops[si];
                    /* The fused op reads sc.in1 at the quantizer's
                       position: nothing may rewrite it in between. And
                       nothing after may read the scaled intermediate
                       (no longer stored). */
                    int safe = 1;
                    if (last_write) {
                        if (range_max_u32(last_write, write_bmax,
                                          sc->in1, c, U) > (uint32_t)si)
                            safe = 0;
                    } else {
                        for (uint32_t k = (uint32_t)si + 1; k < i; k++)
                            if (op_writes(&ops[k], sc->in1, c)) { safe = 0; break; }
                    }
                    if (safe) {
                        if (last_touch) {
                            if (range_max_u32(last_touch, touch_bmax,
                                              sc->out, c, U) > i)
                                safe = 0;
                        } else {
                            for (uint32_t k = i + 1; k < n; k++)
                                if (op_reads(&ops[k], sc->out, c) ||
                                    op_writes(&ops[k], sc->out, c)) { safe = 0; break; }
                        }
                    }
                    if (safe) {
                        op_t f;
                        memset(&f, 0, sizeof(f));
                        f.opcode = OP_SCALE_Q8;
                        f.out = o->out; f.in1 = sc->in1; f.in2 = sc->in2;
                        f.count = c;
                        fused_ops[nfused++] = f;
                        anchor[i] = (int32_t)(nfused - 1);
                        used[si] = used[i] = 1;
                        fused_here = 1;
                    }
                }
            }

            if (!fused_here && o->opcode == OP_ADD && o->in1 != o->in2) {
                int32_t li = prod_find(&tab, ops, used, PROD_LFO,
                                       o->in2, c, 0, 0, i);
                if (li >= 0) {
                    const op_t *lfo = &ops[li];
                    uint32_t skip[2] = { (uint32_t)li, i };
                    int ok = have_counts
                        ? scratch_private_buf(e, ops, n, lfo->out, c, skip, 2, rc, wc)
                        : scratch_private_scan(ops, n, lfo->out, c, skip, 2);
                    if (ok) {
                        op_t f;
                        memset(&f, 0, sizeof(f));
                        f.opcode = OP_LFO_ADD;
                        f.out = o->out; f.in1 = o->in1; f.in2 = lfo->in2;
                        f.count = c; f.curve_id = lfo->curve_id;
                        fused_ops[nfused++] = f;
                        anchor[i] = (int32_t)(nfused - 1);
                        used[li] = used[i] = 1;
                    }
                }
            }
        }

        /* Publish op i's writes for the next quantizer's between-check. */
        if (last_write) {
            dmxe_range_t r[1];
            uint32_t nw = op_write_ranges(e, &ops[i], r);
            for (uint32_t k = 0; k < nw; k++) {
                uint32_t end = range_end_clamped(e, r[k]);
                for (uint32_t s = r[k].start; s < end; s++) {
                    last_write[s] = i;
                    write_bmax[s / FUSE_BLOCK] = i;
                }
            }
        }
        prod_insert(&tab, ops, i);
    }

    /* Emit: original order, skipping chain members, fused op at the anchor. */
    uint32_t w = 0;
    for (uint32_t i = 0; i < n; i++) {
        if (anchor[i] >= 0) { ops[w++] = fused_ops[(uint32_t)anchor[i]]; continue; }
        if (used[i]) continue;
        ops[w++] = ops[i];
    }

    prod_tab_free(&tab);
    free(rc); free(wc);
    free(last_touch); free(touch_bmax);
    free(last_write); free(write_bmax);
    free(used); free(anchor); free(fused_ops);
    return w;
}

/* ── compile & run ────────────────────────────────────────────────── */

int dmxe_compile_ex(dmxe_engine_t *e, int auto_fuse)
{
    if (!e) return -1;
    if (e->sticky) return -1;
    if (e->is_compiled) return 0;

    uint32_t n = e->ops_count;
    op_t *sorted = (op_t *)malloc((size_t)(n + 1u) * sizeof(*sorted));
    if (!sorted) return fail_sticky(e, "program allocation failed");

    n = dag_sort(e, e->ops, n, sorted);    /* levels + ordering  */
    if (auto_fuse) n = fuse_chains(e, sorted, n); /* chain fusion  */
    n = fuse_adjacent(sorted, n);          /* contiguous merging */
    memset(&sorted[n], 0, sizeof(sorted[n]));
    sorted[n].opcode = OP_END;

    if (core_load(&e->core, e, sorted, n + 1u) != 0) {
        free(sorted);
        return fail_sticky(e, "program load failed");
    }

    if (e->staging_borrowed) {
        free(e->staging);
        e->staging = NULL;
        e->staging_borrowed = 0;
    }
    if (e->core.slot_width == DMXE_SLOT_W32) {
        e->staging = sorted;            /* core borrowed our buffer */
        e->staging_borrowed = 1;
    } else {
        free(sorted);                   /* core owns its packed copy */
    }

    e->is_compiled = 1;
    return 0;
}

int dmxe_compile(dmxe_engine_t *e)
{
    return dmxe_compile_ex(e, 1);
}

static void advance_cuelists(dmxe_engine_t *e, uint64_t new_time)
{
    for (uint32_t i = 0; i < DMXE_MAX_CLISTS; i++) {
        clist_t *cl = &e->core.cuelists[i];
        if (!cl->playing) continue;

        uint64_t fade = e->cl_fade_us[i];
        if (fade == 0) { cl->fade_progress = 1.0f; continue; }

        uint64_t dt = (new_time >= cl->trigger_us) ? (new_time - cl->trigger_us) : 0u;
        float t = (float)((double)dt / (double)fade);
        if (t >= 1.0f) {
            if (cl->looping) {
                cl->trigger_us    = new_time;
                cl->fade_progress = 0.0f;
            } else {
                cl->fade_progress = 1.0f;
            }
        } else {
            cl->fade_progress = t;
        }
    }
}

void dmxe_tick(dmxe_engine_t *e, uint64_t delta_us)
{
    if (!e) return;
    if (!e->is_compiled && dmxe_compile(e) != 0) return;

    uint64_t new_time = e->core.time_us + delta_us;
    advance_cuelists(e, new_time);
    core_tick(&e->core, delta_us, e->arena);
}

/* ── cuelist control ──────────────────────────────────────────────── */

void dmxe_cuelist_play(dmxe_engine_t *e, uint32_t id, int loop)
{
    if (!e || id >= DMXE_MAX_CLISTS) return;
    core_cuelist_play(&e->core, id, loop);
}

void dmxe_cuelist_stop(dmxe_engine_t *e, uint32_t id)
{
    if (!e || id >= DMXE_MAX_CLISTS) return;
    core_cuelist_stop(&e->core, id);
}

int dmxe_cuelist_playing(dmxe_engine_t *e, uint32_t id)
{
    if (!e || id >= DMXE_MAX_CLISTS) return 0;
    return e->core.cuelists[id].playing ? 1 : 0;
}

void dmxe_cuelist_go(dmxe_engine_t *e, uint32_t id)
{
    if (!e || id >= DMXE_MAX_CLISTS) return;
    core_cuelist_go(&e->core, id);
}

void dmxe_cuelist_set_fade(dmxe_engine_t *e, uint32_t id, uint32_t fade_us)
{
    if (!e || id >= DMXE_MAX_CLISTS) return;
    e->cl_fade_us[id] = fade_us;
}

/* ── curves ───────────────────────────────────────────────────────── */

void dmxe_curve_set(dmxe_engine_t *e, uint8_t curve_id, const float *lut1024)
{
    if (!e || !lut1024 || curve_id >= DMXE_N_CURVES) return;
    memcpy(&e->core.curves[(uint32_t)curve_id * DMXE_CURVE_N],
           lut1024, DMXE_CURVE_N * sizeof(float));
}

const float *dmxe_curve_get(dmxe_engine_t *e, uint8_t curve_id)
{
    if (!e || curve_id >= DMXE_N_CURVES) return NULL;
    return &e->core.curves[(uint32_t)curve_id * DMXE_CURVE_N];
}

/* ── output & introspection ───────────────────────────────────────── */

int dmxe_wire_u8(const dmxe_engine_t *e, dmxe_buf_t buf, uint8_t *out, uint32_t count)
{
    if (!e || !out || buf == DMXE_INVALID_BUF ||
        (uint32_t)buf + count > (uint32_t)e->arena_used)
        return -1;
    for (uint32_t k = 0; k < count; k++) {
        float v = e->arena[(uint32_t)buf + k];
        if (v < 0.0f)   v = 0.0f;
        if (v > 255.0f) v = 255.0f;
        out[k] = (uint8_t)(v + 0.5f);
    }
    return 0;
}

uint64_t dmxe_time_us(const dmxe_engine_t *e)
{ return e ? e->core.time_us : 0u; }

uint32_t dmxe_program_len(const dmxe_engine_t *e)
{ return e ? e->core.program_len : 0u; }

int dmxe_program_16bit(const dmxe_engine_t *e)
{ return e && e->core.slot_width == DMXE_SLOT_W16; }

const char *dmxe_error(const dmxe_engine_t *e)
{ return (e && e->error[0]) ? e->error : NULL; }

uint32_t dmxe_arena_used(const dmxe_engine_t *e)
{ return e ? e->arena_used : 0u; }

uint32_t dmxe_arena_capacity(const dmxe_engine_t *e)
{ return e ? e->arena_capacity : 0u; }