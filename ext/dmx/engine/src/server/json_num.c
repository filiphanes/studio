/* json_num.c — see json_num.h. %.{prec}g semantics:
 *
 *   P = significant digits (prec). X = floor(log10(|v|)) after rounding
 *   to P digits. Use %e-style iff X < -4 or X >= P, else fixed style;
 *   strip trailing zeros in the fraction (and a bare point); exponent is
 *   at least two digits with an explicit sign.
 *
 * Exactness argument (fast path, prec <= 9):
 *   The decimal exponent X is found with table-jump loops (approximate
 *   is fine), then the mantissa is normalized with ONE division/
 *   multiplication by a precomputed power of ten — total input error
 *   <= 2 ulp. The rounding decision happens on `scaled = a * 10^(P-1)`;
 *   if it lands within GUARD of a .5 tie we fall back to snprintf, so
 *   any accepted rounding matches the exact-decimal rounding printf
 *   performs (the propagated error, ~2e-7 at worst, is far below GUARD,
 *   and GUARD is far above the scaled-value ulp). Outside the fast-path
 *   domain everything defers to libc, so the worst case is identical
 *   output at slightly higher cost.
 */
#include "json_num.h"
#include <math.h>
#include <stdio.h>

#define FAST_MAX_PREC 9
#define TIE_GUARD 1e-6

/* 10^k, exactly representable doubles up to 1e22. */
static const double P10[] = {
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
};

int fmt_g(char *out, size_t cap, double v, int prec)
{
    if (prec < 1 || prec > 15) return -1;
    if (prec > FAST_MAX_PREC)
        return snprintf(out, cap, "%.*g", prec, v);

    double av = fabs(v);
    if (!(av >= 1e-300 && av < 1e300))       /* 0, denormal, inf, NaN */
        return snprintf(out, cap, "%.*g", prec, v);

    /* Approximate decimal exponent X with table jumps. */
    int X = 0;
    while (av >= 1e8)  { av *= 1e-8; X += 8; }
    while (av <  1e-8 && X > -296) { av *= 1e8; X -= 8; }
    while (av >= 10.0) { av *= 1e-1; X += 1; }
    while (av <  1.0)  { av *= 1e1;  X -= 1; }

    /* Exact re-normalization of the ORIGINAL value by one table power. */
    av = fabs(v);
    if (X >= 0) {
        if (X < (int)(sizeof P10 / sizeof *P10)) av /= P10[X];
        else return snprintf(out, cap, "%.*g", prec, v);
    } else {
        if (-X < (int)(sizeof P10 / sizeof *P10)) av *= P10[-X];
        else return snprintf(out, cap, "%.*g", prec, v);
    }
    /* 1-ulp rounding of the division may cross a decade edge — nudge. */
    if (av >= 10.0)      { av *= 0.1; X++; }
    else if (av < 1.0)   { av *= 10.0; X--; }

    /* Round the mantissa to P significant digits. */
    long long scale = 1;
    for (int i = 0; i < prec - 1; i++) scale *= 10;
    double scaled = av * (double)scale;
    double frac = scaled - floor(scaled);
    if (fabs(frac - 0.5) < TIE_GUARD)        /* too close to a tie to */
        return snprintf(out, cap, "%.*g", prec, v);   /* trust 2 ulp */

    long long m = (long long)(scaled + 0.5);
    if (m >= scale * 10) {                   /* 9.99… rolled to 10.00… */
        m /= 10;
        X++;
    }

    char digits[24];                         /* P significant digits */
    int nd = 0;
    {
        char rev[24];
        long long t = m;
        while (t > 0) { rev[nd++] = (char)('0' + (int)(t % 10)); t /= 10; }
        for (int i = 0; i < nd; i++) digits[i] = rev[nd - 1 - i];
    }

    int exp_style = (X >= prec) || (X < -4);
    int keep = prec;
    if (!exp_style) {
        int min_keep = (X >= 0) ? X + 1 : 1; /* never strip integer digits */
        while (keep > min_keep && digits[keep - 1] == '0') keep--;
    } else {
        while (keep > 1 && digits[keep - 1] == '0') keep--;
    }

    char body[48];
    int nb = 0;

    if (exp_style) {
        body[nb++] = digits[0];
        if (keep > 1) {
            body[nb++] = '.';
            for (int i = 1; i < keep; i++) body[nb++] = digits[i];
        }
        body[nb++] = 'e';
        body[nb++] = X < 0 ? '-' : '+';
        int e = X < 0 ? -X : X;
        char er[8]; int en = 0;
        while (e > 0) { er[en++] = (char)('0' + e % 10); e /= 10; }
        if (en < 2) body[nb++] = '0';
        for (int i = en - 1; i >= 0; i--) body[nb++] = er[i];
    } else if (X >= 0) {
        /* point after the (X+1)-th digit */
        for (int i = 0; i <= X && i < keep; i++) body[nb++] = digits[i];
        if (keep > X + 1) {
            body[nb++] = '.';
            for (int i = X + 1; i < keep; i++) body[nb++] = digits[i];
        }
    } else {
        body[nb++] = '0';
        body[nb++] = '.';
        for (int z = 0; z < -X - 1; z++) body[nb++] = '0';
        for (int i = 0; i < keep; i++) body[nb++] = digits[i];
    }

    size_t need = (size_t)nb + (size_t)(signbit(v) ? 1 : 0);
    if (cap < need + 1) return -1;
    size_t w = 0;
    if (signbit(v)) out[w++] = '-';
    for (int i = 0; i < nb; i++) out[w++] = body[i];
    out[w] = 0;
    return (int)w;
}
