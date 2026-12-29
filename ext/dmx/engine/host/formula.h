/* formula.h — the formula language of a held value, as public/formula.js defines it (docs/MESH.md "Held values"):
 * `if(live, under * 0.2, under)`, one expression over named values. It needs yyjson only, so `make test` checks it alone. */
#ifndef DMX_FORMULA_H
#define DMX_FORMULA_H

#include <stddef.h>
#include "yyjson.h"

/* A value: F_NONE is one that is missing, which most of what reads it is then too. F_JSON is a list or a record. */
typedef struct {
    enum { F_NONE, F_NULL, F_BOOL, F_NUM, F_TEXT, F_JSON } t;
    double      n;             /* of a boolean and a number */
    const char *s;
    yyjson_val *j;
} fval_t;

fval_t fval_num(double n);
fval_t fval_of(yyjson_val *v);      /* it shares the text and the list of `v` */
double fval_to_num(fval_t v);       /* NaN for what is no number */
int    fval_equal(fval_t a, fval_t b);

typedef struct formula formula_t;
/* A formula over the values named `names`, or NULL with the reason. */
formula_t *formula_compile(const char *text, const char *const *names, int n, char *err, size_t errcap);
/* Its result for `values`, in the order of the names. A text among it lasts until the next run. */
fval_t     formula_run(const formula_t *f, const fval_t *values);
void       formula_free(formula_t *f);

/* `x` moved from one range to another, clamped to the target range; and rounded to some digits. */
double formula_scale(double x, double in_lo, double in_hi, double out_lo, double out_hi);
double formula_round(double x, double digits);

#endif
