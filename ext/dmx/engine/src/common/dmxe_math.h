#ifndef DMXE_MATH_H
#define DMXE_MATH_H

#include <math.h>

static inline float dmxe_fround(float x)
{
    return (float)((double)x);
}

/* sin/cos are only used to build the curve LUTs at engine init (curve 2,
   sine: 0.5 - 0.5*cos(2 pi t)), never on the hot path. Cross-language
   parity (PARITY.md, todo/06 form-hash tests) needs the LUTs bit-identical
   across C / TS / wasm — libm cosf and JS Math.cos disagree at ~1% of
   arguments by 1 ulp, so these are EXPLICIT f32-disciplined rational
   approximations, op-for-op identical to the TS engines' canonical copies
   (ts/dag/dmxe_simd.ts dmxeSinf/dmxeCosf, ts/scalar/index.ts). Accuracy
   ≈ 2e-5 — far beyond what a lighting curve needs.

   History: a libm passthrough made C and TS sine LUTs differ at dozens of
   indices; a still-earlier polynomial with a broken range reduction made
   every engine's sine LUT a flat 0.5. The full-table parity hashes in
   c/dag/test_dag.c exercise every entry of every LUT, so drift fails fast.

   KEEP BIT-IDENTICAL with the TS mirrors (every operation rounds to f32
   exactly once, same order — C builds use #pragma STDC FP_CONTRACT OFF,
   JS wraps each step in Math.fround). */
static inline float dmxe_bhaskara_sin(float u)
{
    /* Bhaskara's sine rational form on [0, pi]:
       sin(u) ≈ 16u(π−u) / (5π² − 4u(π−u)) */
    const float pi = 3.14159265358979323846f;
    float p   = u * (pi - u);
    float num = 16.0f * p;
    float d1  = 5.0f * pi;
    float den = d1 * pi;
    float d2  = 4.0f * p;
    den = den - d2;
    return num / den;
}

static inline float dmxe_sinf(float x)
{
    /* Canonical sine, x folded into [0, pi] (odd symmetry beyond). */
    const float pi = 3.14159265358979323846f;
    if (x <= pi) return dmxe_bhaskara_sin(x);
    return -dmxe_bhaskara_sin(x - pi);
}

static inline float dmxe_cosf(float theta)
{
    /* Canonical cosine: cos θ = sin(θ + π/2), refolded into [0, 2π).
       Precondition (holds at every LUT-init call site):
       0 ≤ θ ≤ 2π — one conditional subtract suffices. */
    const float pi     = 3.14159265358979323846f;
    const float twopi  = 2.0f * pi;
    const float halfpi = 0.5f * pi;
    float phi = theta + halfpi;
    if (phi >= twopi) phi = phi - twopi;
    return dmxe_sinf(phi);
}

static inline float dmxe_clamp01f(float x)
{
    if (x < 0.0f) return 0.0f;
    if (x > 1.0f) return 1.0f;
    return x;
}

/* SPEC.md section 1: quantize via round_half_even(x * 255). rintf under
   the default FE_TONEAREST rounding mode is exactly round-half-to-even
   (see PARITY.md). A previous version truncated, which disagreed with
   the TS engine at exact ties (127.5 -> 127 instead of 128). */
static inline uint8_t dmxe_quantize_u8(float v)
{
    float i = dmxe_fround(v * 255.0f);
    if (i < 0.0f) i = 0.0f;
    if (i > 255.0f) i = 255.0f;
    return (uint8_t)(int)rintf(i);
}

#endif