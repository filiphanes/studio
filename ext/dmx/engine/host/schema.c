/* schema.c — the manifest's property schemas (the subset this manifest
 * uses): key-pattern matching, `$ref` to `$defs`, and validation that also
 * normalizes a value (defaults for missing fields, unknown fields dropped,
 * integers as integers, numbers as reals). Like the Node SDK, a top-level
 * scalar is coerced ("3" → 3, "on" → true, rounding, clamping to the range)
 * and reported as corrected; anything else that breaks type / enum /
 * range / pattern / required (without a default) is a rejection. */
#include "host.h"

#include <math.h>
#include <regex.h>

static yyjson_doc *g_doc;
static yyjson_val *g_props, *g_defs, *g_cmds;

int schema_load(const char *path, const char *json, size_t len, char *err, size_t errcap)
{
    yyjson_read_err re;
    g_doc = json ? yyjson_read_opts((char *)json, len, 0, NULL, &re) : NULL;
    if (!g_doc) { snprintf(err, errcap, "%s: %s", path, json ? re.msg : "not found"); return -1; }
    yyjson_val *root = yyjson_doc_get_root(g_doc);
    g_props = yyjson_obj_get(root, "properties");
    g_defs = yyjson_obj_get(root, "$defs");
    g_cmds = yyjson_obj_get(root, "commands");
    if (!g_props) { snprintf(err, errcap, "%s: no properties", path); return -1; }
    return 0;
}

/* One key pattern chunk by chunk: `*` is any one chunk. */
static int key_match(const char *pat, const char *key)
{
    while (*pat && *key) {
        const char *pe = strchr(pat, '/'), *ke = strchr(key, '/');
        size_t pl = pe ? (size_t)(pe - pat) : strlen(pat);
        size_t kl = ke ? (size_t)(ke - key) : strlen(key);
        if (!(pl == 1 && pat[0] == '*') && (pl != kl || memcmp(pat, key, pl))) return 0;
        if (!kl) return 0;
        pat += pl; key += kl;
        if ((*pat == '/') != (*key == '/')) return 0;
        if (*pat == '/') { pat++; key++; }
    }
    return !*pat && !*key;
}

static yyjson_val *deref(yyjson_val *s)
{
    for (int i = 0; i < 8 && s && yyjson_is_obj(s); i++) {
        const char *ref = jstr(s, "$ref", NULL);
        if (!ref) return s;
        if (strncmp(ref, "#/$defs/", 8) || !g_defs) return NULL;
        s = yyjson_obj_get(g_defs, ref + 8);
    }
    return s;
}

prop_t schema_prop(const char *key)
{
    prop_t p = { NULL, 0, 1 };
    if (!g_props) return p;
    yyjson_val *exact = yyjson_obj_get(g_props, key), *best = exact;
    if (!best) {
        size_t i, n;
        yyjson_val *k, *v;
        yyjson_obj_foreach(g_props, i, n, k, v) {
            if (key_match(yyjson_get_str(k), key)) { best = v; break; }
        }
    }
    if (!best) return p;
    p.schema = best;
    p.read_only = jbool(best, "readOnly", 0);
    p.persist = jbool(best, "persist", 1);
    return p;
}

yyjson_val *schema_command_input(const char *id)
{
    yyjson_val *c = g_cmds ? yyjson_obj_get(g_cmds, id) : NULL;
    return c ? yyjson_obj_get(c, "input") : NULL;
}

/* ── validation ─────────────────────────────────────────────────────── */
enum { T_NULL = 1, T_BOOL = 2, T_INT = 4, T_NUM = 8, T_STR = 16, T_OBJ = 32, T_ARR = 64 };

static int types_of(yyjson_val *s)
{
    yyjson_val *t = yyjson_obj_get(s, "type");
    int m = 0;
    yyjson_val *one;
    size_t i, n;
    if (!t) return 0;
    if (yyjson_is_arr(t)) {
        yyjson_arr_foreach(t, i, n, one) {
            const char *x = yyjson_get_str(one);
            if (!x) continue;
            m |= !strcmp(x, "null") ? T_NULL : !strcmp(x, "boolean") ? T_BOOL : !strcmp(x, "integer") ? T_INT
               : !strcmp(x, "number") ? T_NUM : !strcmp(x, "string") ? T_STR : !strcmp(x, "object") ? T_OBJ
               : !strcmp(x, "array") ? T_ARR : 0;
        }
        return m;
    }
    const char *x = yyjson_get_str(t);
    if (!x) return 0;
    return !strcmp(x, "null") ? T_NULL : !strcmp(x, "boolean") ? T_BOOL : !strcmp(x, "integer") ? T_INT
         : !strcmp(x, "number") ? T_NUM : !strcmp(x, "string") ? T_STR : !strcmp(x, "object") ? T_OBJ
         : !strcmp(x, "array") ? T_ARR : 0;
}

typedef struct { int top; int *coerced; char *err; size_t errcap; } ck_t;

static int fail(ck_t *c, const char *path, const char *rule)
{
    snprintf(c->err, c->errcap, "%s: %s", path[0] ? path : "value", rule);
    return -1;
}

static int pattern_ok(const char *pat, const char *s)
{
    regex_t re;
    if (regcomp(&re, pat, REG_EXTENDED | REG_NOSUB) != 0) return 1;   /* a broken pattern is a manifest bug */
    int ok = regexec(&re, s, 0, NULL, 0) == 0;
    regfree(&re);
    return ok;
}

static yyjson_mut_val *check(yyjson_mut_doc *d, yyjson_val *v, yyjson_val *s, const char *path, ck_t *c);

static yyjson_mut_val *check_num(yyjson_mut_doc *d, double x, int types, yyjson_val *s, const char *path, ck_t *c)
{
    int integer = (types & T_INT) && !(types & T_NUM);
    if (!isfinite(x)) { fail(c, path, "type"); return NULL; }
    if (integer && x != floor(x)) {
        if (!c->top) { fail(c, path, "type"); return NULL; }
        x = (double)llround(x);
        *c->coerced = 1;
    }
    yyjson_val *mn = yyjson_obj_get(s, "minimum"), *mx = yyjson_obj_get(s, "maximum");
    if (mn && yyjson_is_num(mn) && x < yyjson_get_num(mn)) {
        if (!c->top) { fail(c, path, "minimum"); return NULL; }
        x = yyjson_get_num(mn);
        *c->coerced = 1;
    }
    if (mx && yyjson_is_num(mx) && x > yyjson_get_num(mx)) {
        if (!c->top) { fail(c, path, "maximum"); return NULL; }
        x = yyjson_get_num(mx);
        *c->coerced = 1;
    }
    return integer ? yyjson_mut_sint(d, (int64_t)x) : yyjson_mut_real(d, x);
}

static yyjson_mut_val *check(yyjson_mut_doc *d, yyjson_val *v, yyjson_val *s, const char *path, ck_t *c)
{
    s = deref(s);
    if (!s || !yyjson_is_obj(s)) return yyjson_val_mut_copy(d, v);
    int types = types_of(s);
    yyjson_val *en = yyjson_obj_get(s, "enum");

    if (yyjson_is_null(v)) {
        if (types && !(types & T_NULL)) { fail(c, path, "type"); return NULL; }
        return yyjson_mut_null(d);
    }
    if (yyjson_is_bool(v)) {
        if (types & T_BOOL || !types) return yyjson_mut_bool(d, yyjson_get_bool(v));
        if (c->top && (types & (T_INT | T_NUM))) { *c->coerced = 1; return check_num(d, yyjson_get_bool(v) ? 1 : 0, types, s, path, c); }
        fail(c, path, "type");
        return NULL;
    }
    if (yyjson_is_num(v)) {
        double x = yyjson_get_num(v);
        if (types & (T_INT | T_NUM) || !types) return check_num(d, x, types ? types : T_NUM, s, path, c);
        if (c->top && (types & T_BOOL) && (x == 0 || x == 1)) { *c->coerced = 1; return yyjson_mut_bool(d, x == 1); }
        fail(c, path, "type");
        return NULL;
    }
    if (yyjson_is_str(v)) {
        const char *str = yyjson_get_str(v);
        if (!(types & T_STR) && types) {
            if (c->top && (types & (T_INT | T_NUM)) && *str) {
                char *end;
                double x = strtod(str, &end);
                while (*end == ' ') end++;
                if (!*end) { *c->coerced = 1; return check_num(d, x, types, s, path, c); }
            }
            if (c->top && (types & T_BOOL)) {
                if (!strcasecmp(str, "true") || !strcmp(str, "1") || !strcasecmp(str, "on")) { *c->coerced = 1; return yyjson_mut_true(d); }
                if (!strcasecmp(str, "false") || !strcmp(str, "0") || !strcasecmp(str, "off")) { *c->coerced = 1; return yyjson_mut_false(d); }
            }
            fail(c, path, "type");
            return NULL;
        }
        if (en && yyjson_is_arr(en)) {
            int ok = 0;
            size_t i, n;
            yyjson_val *one;
            yyjson_arr_foreach(en, i, n, one) if (yyjson_is_str(one) && !strcmp(yyjson_get_str(one), str)) ok = 1;
            if (!ok) { fail(c, path, "enum"); return NULL; }
        }
        const char *pat = jstr(s, "pattern", NULL);
        if (pat && !pattern_ok(pat, str)) { fail(c, path, "pattern"); return NULL; }
        long long ml = jint(s, "maxLength", -1);
        if (ml >= 0 && (long long)strlen(str) > ml) return yyjson_mut_strncpy(d, str, (size_t)ml);
        return yyjson_mut_strcpy(d, str);
    }
    if (yyjson_is_arr(v)) {
        if (types && !(types & T_ARR)) { fail(c, path, "type"); return NULL; }
        yyjson_val *items = yyjson_obj_get(s, "items");
        yyjson_mut_val *arr = yyjson_mut_arr(d);
        size_t i, n;
        yyjson_val *one;
        int top = c->top;
        c->top = 0;
        yyjson_arr_foreach(v, i, n, one) {
            char p[256];
            snprintf(p, sizeof p, "%s%s%zu", path, path[0] ? "." : "", i);
            yyjson_mut_val *mv = items ? check(d, one, items, p, c) : yyjson_val_mut_copy(d, one);
            if (!mv) { c->top = top; return NULL; }
            yyjson_mut_arr_append(arr, mv);
        }
        c->top = top;
        return arr;
    }
    if (yyjson_is_obj(v)) {
        if (types && !(types & T_OBJ)) { fail(c, path, "type"); return NULL; }
        yyjson_val *props = yyjson_obj_get(s, "properties");
        if (!props) return yyjson_val_mut_copy(d, v);
        yyjson_val *req = yyjson_obj_get(s, "required");
        yyjson_mut_val *obj = yyjson_mut_obj(d);
        size_t i, n;
        yyjson_val *k, *ps;
        int top = c->top;
        c->top = 0;
        yyjson_obj_foreach(props, i, n, k, ps) {
            const char *name = yyjson_get_str(k);
            char p[256];
            snprintf(p, sizeof p, "%s%s%s", path, path[0] ? "." : "", name);
            yyjson_val *pv = yyjson_obj_get(v, name);
            yyjson_mut_val *mv = NULL;
            if (pv) {
                mv = check(d, pv, ps, p, c);
                if (!mv) { c->top = top; return NULL; }
            } else {
                yyjson_val *dps = deref(ps);
                yyjson_val *def = dps ? yyjson_obj_get(dps, "default") : NULL;
                if (def) mv = check(d, def, ps, p, c);
                else {
                    int required = 0;
                    size_t ri, rn;
                    yyjson_val *r;
                    if (req) yyjson_arr_foreach(req, ri, rn, r) if (yyjson_is_str(r) && !strcmp(yyjson_get_str(r), name)) required = 1;
                    if (required) { fail(c, p, "required"); c->top = top; return NULL; }
                }
            }
            if (mv) yyjson_mut_obj_add(obj, yyjson_mut_strcpy(d, name), mv);
        }
        c->top = top;
        return obj;
    }
    return yyjson_val_mut_copy(d, v);
}

yyjson_doc *schema_check(yyjson_val *val, yyjson_val *schema, int top,
                         int *coerced, char *err, size_t errcap)
{
    int dummy = 0;
    ck_t c = { top, coerced ? coerced : &dummy, err, errcap };
    *c.coerced = 0;
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *mv = check(d, val, schema, "", &c);
    yyjson_doc *out = NULL;
    if (mv) {
        yyjson_mut_doc_set_root(d, mv);
        out = yyjson_mut_doc_imut_copy(d, NULL);
    }
    yyjson_mut_doc_free(d);
    return out;
}
