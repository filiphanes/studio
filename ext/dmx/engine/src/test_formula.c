/* test_formula.c — host/formula.c against public/formula.js: every case of formula-cases.mjs has the same result.
 * Usage: test_formula <cases.json>; the exit code is 1 when one differs. */
#include "formula.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void show(fval_t v, char *buf, size_t cap)
{
    if (v.t == F_NONE) snprintf(buf, cap, "nothing");
    else if (v.t == F_NULL) snprintf(buf, cap, "null");
    else if (v.t == F_BOOL) snprintf(buf, cap, "%s", v.n ? "true" : "false");
    else if (v.t == F_NUM) snprintf(buf, cap, "%.17g", v.n);
    else if (v.t == F_TEXT) snprintf(buf, cap, "\"%s\"", v.s);
    else snprintf(buf, cap, "a list or record");
}

/* The last digits of a power or a logarithm are the C library's. */
static int near(double a, double b) { return a == b || fabs(a - b) <= 1e-12 * fmax(fabs(a), fabs(b)); }

static int same(fval_t a, fval_t b)
{
    if (a.t != b.t) return 0;
    if (a.t == F_BOOL) return a.n == b.n;
    if (a.t == F_NUM) return near(a.n, b.n);
    if (a.t == F_TEXT) return !strcmp(a.s, b.s);
    return a.t != F_JSON || a.j == b.j || yyjson_equals(a.j, b.j);
}

int main(int argc, char **argv)
{
    yyjson_read_err at;
    yyjson_doc *doc = argc > 1 ? yyjson_read_file(argv[1], 0, NULL, &at) : NULL;
    if (!doc) { fprintf(stderr, "test_formula <cases.json>\n"); return 2; }
    size_t i, n, k, m;
    yyjson_val *one, *name;
    int bad = 0;
    yyjson_arr_foreach(yyjson_doc_get_root(doc), i, n, one) {
        const char *names[32], *text = yyjson_get_str(yyjson_obj_get(one, "text"));
        fval_t values[32];
        yyjson_arr_foreach(yyjson_obj_get(one, "names"), k, m, name) {
            names[k] = yyjson_get_str(name);
            values[k] = fval_of(yyjson_obj_get(yyjson_obj_get(one, "values"), names[k]));
        }
        char err[200] = "", got[400], want[400];
        formula_t *f = formula_compile(text, names, (int)m, err, sizeof err);
        int wants_error = yyjson_obj_get(one, "error") != NULL;
        fval_t v = f ? formula_run(f, values) : fval_of(NULL), w = fval_of(yyjson_obj_get(one, "result"));
        if (!f != wants_error || (!f && !err[0]) || (f && !same(v, w))) {
            show(v, got, sizeof got);
            show(w, want, sizeof want);
            if (bad++ < 20) printf("  %s\n    here %s, in JavaScript %s\n", text, f ? got : err, wants_error ? "an error" : want);
        }
        formula_free(f);
    }
    /* deeper than anybody writes: refused, not a crash */
    char deep[2001];
    const char *const opens[] = { "(", "-", "not ", "abs(" };
    for (k = 0; k < 4; k++) {
        size_t len = 0;
        while (len + strlen(opens[k]) < sizeof deep) len += (size_t)snprintf(deep + len, sizeof deep - len, "%s", opens[k]);
        char err[200] = "";
        formula_t *f = formula_compile(deep, NULL, 0, err, sizeof err);
        if (f || !strstr(err, "deep")) { printf("  %s…: %s\n", opens[k], err); bad++; }
        formula_free(f);
    }
    printf("formulas: %zu compared with public/formula.js, %d differ\n", n, bad);
    yyjson_doc_free(doc);
    return bad ? 1 : 0;
}
