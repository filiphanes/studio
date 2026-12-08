/* json_num.h — printf("%.{prec}g") without libc formatting cost.
 *
 * fmt_g() reproduces %.{prec}g output byte-for-byte for finite doubles
 * (verified differentially by test_fmt), fast enough to call per JSON
 * number token. prec ∈ [1,15]; anything else (or non-finite/out-of-
 * domain input) falls back to snprintf, so the worst case is libc.
 * Used by the JSON writers (show_json.c, osc_query.c) to keep the wire
 * number format stable while dropping the per-token printf overhead. */
#ifndef DMX_SERVER_JSON_NUM_H
#define DMX_SERVER_JSON_NUM_H

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Format v like printf("%.{prec}g"). Returns the number of characters
   written (excluding NUL), or -1 if `cap` is too small / prec invalid.
   `out` is always NUL-terminated on success. */
int fmt_g(char *out, size_t cap, double v, int prec);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SERVER_JSON_NUM_H */
