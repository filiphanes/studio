/* formula.c — the formula language (formula.h), word for word that of public/formula.js: numbers, "text", true/false/null, the
 * values by name; + - * / %, = != < <= > >=, and/or/not, parentheses and the FUNCTIONS below. `+` joins when either side is a
 * text. engine/formula-cases.mjs compares the two (`make test`). Not the same: two texts that are no numbers are ordered by
 * their lower-case letters' codes and not by a language's alphabet, and upper()/lower() know the letters of Latin, Cyrillic and
 * unaccented Greek. One thread uses it at a time. */
#include "formula.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_DEPTH 60    /* of parentheses, calls and signs: the parser calls itself */
#define MAX_ARGS 99

typedef enum { N_CONST, N_VALUE, N_NEG, N_NOT, N_OR, N_AND, N_EQ, N_NE, N_LT, N_LE, N_GT, N_GE, N_ADD, N_SUB, N_MUL, N_DIV, N_MOD, N_IF, N_CALL } kind_t;

struct formula {
    kind_t      k;
    fval_t      v;             /* N_CONST */
    char       *text;          /* and the text of one */
    int         at;            /* N_VALUE: which; N_CALL: the function */
    int         argc;
    formula_t **arg;
};

/* ── texts that last until the next run ─────────────────────────────── */
typedef struct chunk { struct chunk *next; char s[]; } chunk_t;
static chunk_t *g_texts;

static char *room(size_t len)
{
    chunk_t *c = malloc(sizeof *c + len + 1);
    c->next = g_texts;
    g_texts = c;
    c->s[len] = 0;
    return c->s;
}
static void drop_texts(void)
{
    while (g_texts) {
        chunk_t *next = g_texts->next;
        free(g_texts);
        g_texts = next;
    }
}

/* ── values ─────────────────────────────────────────────────────────── */
static const fval_t NONE = { F_NONE, 0, NULL, NULL };
fval_t fval_num(double n) { return (fval_t){ F_NUM, n, NULL, NULL }; }
static fval_t of_bool(int b) { return (fval_t){ F_BOOL, b != 0, NULL, NULL }; }
static fval_t of_text(const char *s) { return (fval_t){ F_TEXT, 0, s, NULL }; }

fval_t fval_of(yyjson_val *v)
{
    if (!v) return NONE;
    if (yyjson_is_num(v)) return fval_num(yyjson_get_num(v));
    if (yyjson_is_bool(v)) return of_bool(yyjson_get_bool(v));
    if (yyjson_is_str(v)) return of_text(yyjson_get_str(v));
    if (yyjson_is_null(v)) return (fval_t){ F_NULL, 0, NULL, NULL };
    return (fval_t){ F_JSON, 0, NULL, v };
}

static int is_space(char c) { return c == ' ' || (c >= '\t' && c <= '\r'); }

/* Number("…") of JavaScript; a blank text is no number here. */
static double text_num(const char *s)
{
    while (is_space(*s)) s++;
    size_t n = strlen(s);
    while (n && is_space(s[n - 1])) n--;
    if (!n || n > 400) return NAN;
    char buf[401], *end;
    memcpy(buf, s, n);
    buf[n] = 0;
    if (buf[0] == '0' && (buf[1] == 'x' || buf[1] == 'X' || buf[1] == 'b' || buf[1] == 'B' || buf[1] == 'o' || buf[1] == 'O')) {
        int base = (buf[1] | 32) == 'x' ? 16 : (buf[1] | 32) == 'o' ? 8 : 2;
        if (!buf[2] || buf[2] == '-' || buf[2] == '+' || is_space(buf[2]) || !strncmp(buf + 2, "0x", 2)) return NAN;
        double v = (double)strtoull(buf + 2, &end, base);
        return *end ? NAN : v;
    }
    const char *digits = buf + (*buf == '-' || *buf == '+');
    if (!strcmp(digits, "Infinity")) return *buf == '-' ? -INFINITY : INFINITY;
    if (strspn(buf, "0123456789+-.eE") != n) return NAN;
    double v = strtod(buf, &end);
    return *end ? NAN : v;
}

double fval_to_num(fval_t v)
{
    return v.t == F_NUM || v.t == F_BOOL ? v.n : v.t == F_TEXT ? text_num(v.s) : NAN;
}

/* String(number) of JavaScript: the shortest digits that read back as the same number. */
static const char *num_text(double v)
{
    if (isnan(v)) return "NaN";
    if (isinf(v)) return v < 0 ? "-Infinity" : "Infinity";
    if (v == 0) return "0";
    char e[40], digits[24];
    int p = 0;
    do snprintf(e, sizeof e, "%.*e", p, fabs(v)); while (strtod(e, NULL) != fabs(v) && ++p < 17);
    int k = 0;
    for (const char *c = e; *c && *c != 'e'; c++) if (*c >= '0' && *c <= '9') digits[k++] = *c;
    digits[k] = 0;
    int n = atoi(strchr(e, 'e') + 1) + 1;       /* the digits before the point */
    const size_t cap = 48;
    char *out = room(cap);
    const char *sign = v < 0 ? "-" : "";
    if (n > 21 || n <= -6) snprintf(out, cap, "%s%c%s%se%c%d", sign, digits[0], k > 1 ? "." : "", digits + 1, n > 0 ? '+' : '-', abs(n - 1));
    else if (n <= 0) snprintf(out, cap, "%s0.%.*s%s", sign, -n, "000000", digits);
    else if (k <= n) snprintf(out, cap, "%s%s%.*s", sign, digits, n - k, "000000000000000000000");
    else snprintf(out, cap, "%s%.*s.%s", sign, n, digits, digits + n);
    return out;
}

static const char *text_of(fval_t v)
{
    switch (v.t) {
    case F_BOOL: return v.n ? "true" : "false";
    case F_NUM: return num_text(v.n);
    case F_TEXT: return v.s;
    case F_JSON: {
        size_t n = 0;
        char *json = yyjson_val_write(v.j, 0, &n), *out = room(n);
        if (json) memcpy(out, json, n);
        free(json);
        return out;
    }
    default: return "";
    }
}

int fval_equal(fval_t a, fval_t b)
{
    int no_a = a.t == F_NONE || a.t == F_NULL, no_b = b.t == F_NONE || b.t == F_NULL;
    if (no_a || no_b) return no_a && no_b;
    if (a.t == F_NUM || b.t == F_NUM) return fval_to_num(a) == fval_to_num(b);
    return !strcmp(text_of(a), text_of(b));
}

/* ── letters ────────────────────────────────────────────────────────── */
static uint32_t next_cp(const char **s)
{
    const unsigned char *p = (const unsigned char *)*s;
    int more = p[0] < 0x80 ? 0 : p[0] >= 0xF0 ? 3 : p[0] >= 0xE0 ? 2 : 1;
    uint32_t cp = more == 0 ? p[0] : more == 1 ? p[0] & 0x1F : more == 2 ? p[0] & 0x0F : p[0] & 0x07;
    for (int i = 1; i <= more; i++) {
        if ((p[i] & 0xC0) != 0x80) { *s += i; return 0xFFFD; }
        cp = cp << 6 | (p[i] & 0x3F);
    }
    *s += more + 1;
    return cp;
}
static char *put_cp(char *o, uint32_t cp)
{
    if (cp < 0x80) *o++ = (char)cp;
    else if (cp < 0x800) { *o++ = (char)(0xC0 | cp >> 6); *o++ = (char)(0x80 | (cp & 0x3F)); }
    else if (cp < 0x10000) { *o++ = (char)(0xE0 | cp >> 12); *o++ = (char)(0x80 | (cp >> 6 & 0x3F)); *o++ = (char)(0x80 | (cp & 0x3F)); }
    else { *o++ = (char)(0xF0 | cp >> 18); *o++ = (char)(0x80 | (cp >> 12 & 0x3F)); *o++ = (char)(0x80 | (cp >> 6 & 0x3F)); *o++ = (char)(0x80 | (cp & 0x3F)); }
    return o;
}
/* The pairs of Latin Extended-A: the capital first, on even codes or on odd ones. */
static int is_pair(uint32_t cp, int *odd)
{
    *odd = (cp >= 0x139 && cp <= 0x148) || (cp >= 0x179 && cp <= 0x17E);
    return *odd || (cp >= 0x100 && cp <= 0x137 && cp != 0x130 && cp != 0x131) || (cp >= 0x14A && cp <= 0x177);
}
static uint32_t lower(uint32_t cp)
{
    int odd;
    if ((cp >= 'A' && cp <= 'Z') || (cp >= 0xC0 && cp <= 0xDE && cp != 0xD7) || (cp >= 0x391 && cp <= 0x3A9 && cp != 0x3A2) || (cp >= 0x410 && cp <= 0x42F)) return cp + 32;
    if (cp >= 0x400 && cp <= 0x40F) return cp + 80;
    if (cp == 0x178) return 0xFF;
    return is_pair(cp, &odd) && (cp & 1) == (uint32_t)odd ? cp + 1 : cp;
}
static uint32_t upper(uint32_t cp)
{
    int odd;
    if ((cp >= 'a' && cp <= 'z') || (cp >= 0xE0 && cp <= 0xFE && cp != 0xF7) || (cp >= 0x3B1 && cp <= 0x3C9 && cp != 0x3C2) || (cp >= 0x430 && cp <= 0x44F)) return cp - 32;
    if (cp >= 0x450 && cp <= 0x45F) return cp - 80;
    if (cp == 0xFF) return 0x178;
    return is_pair(cp, &odd) && (cp & 1) != (uint32_t)odd ? cp - 1 : cp;
}
static const char *cased(const char *s, uint32_t (*fn)(uint32_t))
{
    char *out = room(strlen(s) * 3), *o = out;
    while (*s) o = put_cp(o, fn(next_cp(&s)));
    *o = 0;
    return out;
}
/* As JavaScript counts: a character beyond the first 65536 is two. */
static double length_of(const char *s)
{
    double n = 0;
    while (*s) n += next_cp(&s) >= 0x10000 ? 2 : 1;
    return n;
}

/* Below 0, 0 or above 0; NaN when there is no order (a missing value). */
static double order(fval_t a, fval_t b)
{
    double x = fval_to_num(a), y = fval_to_num(b);
    if (a.t == F_TEXT && b.t == F_TEXT && (isnan(x) || isnan(y))) return strcmp(cased(a.s, lower), cased(b.s, lower));
    return x - y;
}

/* ── functions ──────────────────────────────────────────────────────── */
double formula_scale(double x, double in_lo, double in_hi, double out_lo, double out_hi)
{
    if (in_lo == in_hi) return out_lo;
    double f = (x - in_lo) / (in_hi - in_lo);
    if (!isnan(f)) f = fmin(1, fmax(0, f));
    return out_lo + f * (out_hi - out_lo);
}
/* A half goes up, as Math.round does. */
double formula_round(double x, double digits)
{
    double k = pow(10, digits), y = x * k, r = floor(y);
    return (y - r >= 0.5 ? r + 1 : r) / k;
}
static double least(double a, double b) { return isnan(a) || isnan(b) ? NAN : fmin(a, b); }
static double most(double a, double b) { return isnan(a) || isnan(b) ? NAN : fmax(a, b); }

enum { FN_ABS, FN_CEIL, FN_CLAMP, FN_CONTAINS, FN_DB, FN_FLOOR, FN_GAIN, FN_LENGTH, FN_LOWER, FN_MAX, FN_MIN, FN_ROUND, FN_SCALE, FN_UPPER, FN_COUNT };
static const struct { const char *name; int least, most; } FUNCTIONS[FN_COUNT] = {
    { "abs", 1, 1 }, { "ceil", 1, 1 }, { "clamp", 3, 3 }, { "contains", 2, 2 }, { "db", 1, 1 }, { "floor", 1, 1 }, { "gain", 1, 1 },
    { "length", 1, 1 }, { "lower", 1, 1 }, { "max", 1, MAX_ARGS }, { "min", 1, MAX_ARGS }, { "round", 1, 2 }, { "scale", 5, 5 }, { "upper", 1, 1 },
};

static int contains(fval_t a, fval_t b)
{
    if (a.t == F_NONE || a.t == F_NULL) return 0;
    if (a.t == F_JSON && yyjson_is_arr(a.j)) {
        size_t i, n;
        yyjson_val *one;
        yyjson_arr_foreach(a.j, i, n, one) if (fval_equal(fval_of(one), b)) return 1;
        return 0;
    }
    return strstr(cased(text_of(a), lower), cased(text_of(b), lower)) != NULL;
}

static fval_t called(int fn, const fval_t *a, int n)
{
    double x = fval_to_num(a[0]);
    switch (fn) {
    case FN_ABS: return fval_num(fabs(x));
    case FN_CEIL: return fval_num(ceil(x));
    case FN_FLOOR: return fval_num(floor(x));
    case FN_CLAMP: return fval_num(least(fval_to_num(a[2]), most(fval_to_num(a[1]), x)));
    case FN_DB: return fval_num(20 * log10(x));
    case FN_GAIN: return fval_num(pow(10, x / 20));
    case FN_ROUND: return fval_num(formula_round(x, n > 1 ? fval_to_num(a[1]) : 0));
    case FN_SCALE: return fval_num(formula_scale(x, fval_to_num(a[1]), fval_to_num(a[2]), fval_to_num(a[3]), fval_to_num(a[4])));
    case FN_MIN: case FN_MAX:
        for (int i = 1; i < n; i++) x = fn == FN_MIN ? least(x, fval_to_num(a[i])) : most(x, fval_to_num(a[i]));
        return fval_num(x);
    case FN_CONTAINS: return of_bool(contains(a[0], a[1]));
    case FN_LENGTH: return fval_num(a[0].t == F_JSON && yyjson_is_arr(a[0].j) ? (double)yyjson_arr_size(a[0].j) : length_of(text_of(a[0])));
    case FN_LOWER: return of_text(cased(text_of(a[0]), lower));
    case FN_UPPER: return of_text(cased(text_of(a[0]), upper));
    default: return NONE;
    }
}

/* ── evaluation ─────────────────────────────────────────────────────── */
static int is_true(fval_t v)
{
    switch (v.t) {
    case F_BOOL: case F_NUM: return v.n != 0 && !isnan(v.n);
    case F_TEXT: return v.s[0] != 0;
    case F_JSON: return 1;
    default: return 0;
    }
}

static fval_t run(const formula_t *f, const fval_t *values)
{
    fval_t a, b;
    switch (f->k) {
    case N_CONST: return f->v;
    case N_VALUE: return values[f->at];
    case N_NEG: return fval_num(-fval_to_num(run(f->arg[0], values)));
    case N_NOT: return of_bool(!is_true(run(f->arg[0], values)));
    case N_OR: return of_bool(is_true(run(f->arg[0], values)) || is_true(run(f->arg[1], values)));
    case N_AND: return of_bool(is_true(run(f->arg[0], values)) && is_true(run(f->arg[1], values)));
    case N_IF:
        a = run(f->arg[0], values);
        return a.t == F_NONE ? NONE : run(f->arg[is_true(a) ? 1 : 2], values);
    case N_CALL: {
        fval_t args[f->argc];
        int missing = 0;
        for (int i = 0; i < f->argc; i++) missing |= (args[i] = run(f->arg[i], values)).t == F_NONE;
        return missing ? NONE : called(f->at, args, f->argc);
    }
    default: break;
    }
    a = run(f->arg[0], values);
    b = run(f->arg[1], values);
    if (a.t == F_NONE || b.t == F_NONE) return NONE;
    switch (f->k) {
    case N_EQ: return of_bool(fval_equal(a, b));
    case N_NE: return of_bool(!fval_equal(a, b));
    case N_LT: return of_bool(order(a, b) < 0);
    case N_LE: return of_bool(order(a, b) <= 0);
    case N_GT: return of_bool(order(a, b) > 0);
    case N_GE: return of_bool(order(a, b) >= 0);
    case N_ADD:
        if (a.t == F_TEXT || b.t == F_TEXT) {
            const char *x = text_of(a), *y = text_of(b);
            size_t n = strlen(x);
            char *out = room(n + strlen(y));
            memcpy(out, x, n);
            strcpy(out + n, y);
            return of_text(out);
        }
        return fval_num(fval_to_num(a) + fval_to_num(b));
    case N_SUB: return fval_num(fval_to_num(a) - fval_to_num(b));
    case N_MUL: return fval_num(fval_to_num(a) * fval_to_num(b));
    case N_DIV: return fval_num(fval_to_num(a) / fval_to_num(b));
    case N_MOD: return fval_num(fmod(fval_to_num(a), fval_to_num(b)));
    default: return NONE;
    }
}

fval_t formula_run(const formula_t *f, const fval_t *values)
{
    drop_texts();
    fval_t v = run(f, values);
    return v.t == F_NUM && !isfinite(v.n) ? NONE : v;
}

/* ── parsing ────────────────────────────────────────────────────────── */
typedef enum { T_END, T_NUM, T_TEXT, T_NAME, T_OP } token_t;
typedef struct {
    const char *at;             /* what comes after the token */
    token_t     t;
    char        op[4];
    char       *text;           /* of a name and a text */
    double      n;
    const char *const *names;
    int         n_names, depth, failed;
    char       *err;
    size_t      errcap;
} parser_t;

static formula_t *binary(parser_t *p, int level), *single(parser_t *p);

static void *fail(parser_t *p, const char *fmt, const char *what)
{
    if (!p->failed) snprintf(p->err, p->errcap, fmt, what);
    p->failed = 1;
    return NULL;
}

static int is_word(char c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_'; }
static int is_digit(char c) { return c >= '0' && c <= '9'; }

static void next(parser_t *p)
{
    static const char *const OPS[][2] = { { "<=", "<=" }, { ">=", ">=" }, { "!=", "!=" }, { "==", "=" }, { "\xE2\x89\xA4", "<=" }, { "\xE2\x89\xA5", ">=" }, { "\xE2\x89\xA0", "!=" } };
    free(p->text);
    p->text = NULL;
    p->op[0] = 0;
    const char *s = p->at;
    while (is_space(*s) || !strncmp(s, "\xC2\xA0", 2)) s += is_space(*s) ? 1 : 2;
    const char *from = s;
    if (!*s) {
        p->t = T_END;
    } else if (is_digit(*s) || (*s == '.' && is_digit(s[1]))) {
        while (is_digit(*s)) s++;
        if (*s == '.' && is_digit(s[1])) for (s++; is_digit(*s);) s++;
        const char *e = s;
        if (*from != '.' && (*e == 'e' || *e == 'E')) {
            e += e[1] == '+' || e[1] == '-' ? 2 : 1;
            if (is_digit(*e)) for (s = e; is_digit(*s);) s++;
        }
        char *text = strndup(from, (size_t)(s - from));
        p->t = T_NUM;
        p->n = strtod(text, NULL);
        free(text);
    } else if (*s == '"' || *s == '\'') {
        char *o = p->text = malloc(strlen(s));
        for (s++; *s && *s != *from; s++) {
            if (*s == '\\' && s[1]) s++;
            *o++ = *s;
        }
        *o = 0;
        p->t = T_TEXT;
        if (*s) s++;
        else fail(p, "unexpected \"%s\"", *from == '"' ? "\"" : "'");
    } else if (is_word(*s)) {
        while (is_word(*s) || is_digit(*s)) s++;
        p->t = T_NAME;
        p->text = strndup(from, (size_t)(s - from));
    } else {
        p->t = T_OP;
        for (size_t i = 0; i < sizeof OPS / sizeof *OPS && !p->op[0]; i++) {
            if (strncmp(s, OPS[i][0], strlen(OPS[i][0]))) continue;
            strcpy(p->op, OPS[i][1]);
            s += strlen(OPS[i][0]);
        }
        if (!p->op[0] && strchr("-+*/%()=<>,", *s)) p->op[0] = *s++, p->op[1] = 0;
        if (!p->op[0]) {
            next_cp(&s);
            char bad[8];
            snprintf(bad, sizeof bad, "%.*s", (int)(s - from), from);
            fail(p, "unexpected \"%s\"", bad);
        }
    }
    p->at = s;
}

static int is(const parser_t *p, const char *what)
{
    return !p->failed && ((p->t == T_OP && !strcmp(p->op, what)) || (p->t == T_NAME && !strcmp(p->text, what)));
}
static int take(parser_t *p, const char *what)
{
    if (!is(p, what)) return 0;
    next(p);
    return 1;
}
static void *unexpected(parser_t *p)
{
    char num[40];
    snprintf(num, sizeof num, "%g", p->n);
    return p->t == T_END ? fail(p, "the formula is not finished%s", "") : fail(p, "unexpected \"%s\"", p->t == T_OP ? p->op : p->t == T_NUM ? num : p->text);
}

static formula_t *node(kind_t k)
{
    formula_t *f = calloc(1, sizeof *f);
    f->k = k;
    return f;
}
/* Takes `arg`; a part that failed is freed with the whole. */
static void add(formula_t *f, formula_t *arg)
{
    f->arg = realloc(f->arg, (size_t)(f->argc + 1) * sizeof *f->arg);
    f->arg[f->argc++] = arg;
}
static formula_t *with(kind_t k, formula_t *a, formula_t *b)
{
    formula_t *f = node(k);
    add(f, a);
    if (b) add(f, b);
    return f;
}

static formula_t *call(parser_t *p, const char *name)
{
    int at = 0, is_if = !strcmp(name, "if");
    while (at < FN_COUNT && strcmp(FUNCTIONS[at].name, name)) at++;
    if (!is_if && at == FN_COUNT) return fail(p, "no function \"%s\"", name);
    formula_t *f = node(is_if ? N_IF : N_CALL);
    f->at = at;
    if (!take(p, ")")) {
        do {
            formula_t *arg = binary(p, 0);
            if (!arg) { formula_free(f); return NULL; }
            add(f, arg);
        } while (take(p, ","));
        if (!take(p, ")")) { formula_free(f); return unexpected(p); }
    }
    int lo = is_if ? 3 : FUNCTIONS[at].least, hi = is_if ? 3 : FUNCTIONS[at].most;
    if (f->argc >= lo && f->argc <= hi) return f;
    char what[60];
    snprintf(what, sizeof what, lo == hi ? "%s() takes %d values" : "%s() takes %d or more values", name, lo);
    formula_free(f);
    return fail(p, "%s", what);
}

static formula_t *value(parser_t *p)
{
    formula_t *f;
    if (take(p, "(")) {
        f = binary(p, 0);
        if (f && !take(p, ")")) { formula_free(f); return unexpected(p); }
        return f;
    }
    if (take(p, "-")) return (f = single(p)) ? with(N_NEG, f, NULL) : NULL;
    if (take(p, "not")) return (f = binary(p, 2)) ? with(N_NOT, f, NULL) : NULL;
    if (p->t == T_NUM || p->t == T_TEXT) {
        f = node(N_CONST);
        if (p->t == T_NUM) f->v = fval_num(p->n);
        else f->v = of_text(f->text = strdup(p->text));
        next(p);
        return f;
    }
    if (p->t != T_NAME) return unexpected(p);
    char *name = strdup(p->text);
    next(p);
    if (take(p, "(")) {
        f = call(p, name);
    } else if (!strcmp(name, "true") || !strcmp(name, "false")) {
        f = node(N_CONST);
        f->v = of_bool(name[0] == 't');
    } else if (!strcmp(name, "null")) {
        f = node(N_CONST);
        f->v = (fval_t){ F_NULL, 0, NULL, NULL };
    } else {
        int at = 0;
        while (at < p->n_names && strcmp(p->names[at], name)) at++;
        if (at < p->n_names) {
            f = node(N_VALUE);
            f->at = at;
        } else f = fail(p, "no source is named \"%s\"", name);
    }
    free(name);
    return f;
}

static formula_t *single(parser_t *p)
{
    if (p->failed) return NULL;
    if (p->depth >= MAX_DEPTH) return fail(p, "%s", "the formula is too deep");
    p->depth++;
    formula_t *f = value(p);
    p->depth--;
    return f;
}

/* Every binary operator by how tightly it binds. */
static const struct { const char *op; kind_t k; } LEVELS[][7] = {
    { { "or", N_OR } },
    { { "and", N_AND } },
    { { "=", N_EQ }, { "!=", N_NE }, { "<", N_LT }, { "<=", N_LE }, { ">", N_GT }, { ">=", N_GE } },
    { { "+", N_ADD }, { "-", N_SUB } },
    { { "*", N_MUL }, { "/", N_DIV }, { "%", N_MOD } },
};

static formula_t *binary(parser_t *p, int level)
{
    if (level == (int)(sizeof LEVELS / sizeof *LEVELS)) return single(p);
    formula_t *left = binary(p, level + 1);
    while (left) {
        int i = 0;
        while (LEVELS[level][i].op && !is(p, LEVELS[level][i].op)) i++;
        if (!LEVELS[level][i].op) break;
        next(p);
        formula_t *right = binary(p, level + 1);
        if (!right) formula_free(left);
        left = right ? with(LEVELS[level][i].k, left, right) : NULL;
    }
    return left;
}

formula_t *formula_compile(const char *text, const char *const *names, int n, char *err, size_t errcap)
{
    parser_t p = { .at = text, .names = names, .n_names = n, .err = err, .errcap = errcap };
    next(&p);
    formula_t *f = binary(&p, 0);
    if (f && !p.failed && p.t != T_END) unexpected(&p);
    if (p.failed) {
        formula_free(f);
        f = NULL;
    }
    free(p.text);
    return f;
}

void formula_free(formula_t *f)
{
    if (!f) return;
    for (int i = 0; i < f->argc; i++) formula_free(f->arg[i]);
    free(f->arg);
    free(f->text);
    free(f);
}
