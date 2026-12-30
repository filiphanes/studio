/* holds.c — held values (docs/MESH.md "Held values"): the playbacks of the whole show, playback/<ext>/<id>, and what they
 * make of the levels and of the current cue of each list. As sdk/node/holds.js does it for the Node backends, with the same
 * records (public/playback.js), but for this:
 *
 * - What a line is worked out from (formula.c, and the other conversions of public/rule.js but for a text) is looked at with
 *   every frame, so there is nothing to follow but the keys that its sources name (source_t).
 * - A held level moves with every DMX frame, and in KV every PUT_MS and at the end of a fade.
 * - Nobody but this process changes these keys and no device reports them, so whatever else changes one that is held (a set
 *   request, a command, a cue list that goes on by itself) is a hand on it: it counts at once, and goes when what holds the key goes.
 *
 * held/dmx/... is written before the key itself, so what was under a held value is known after a restart too. Main thread only. */
#include "host.h"
#include "formula.h"

#include <math.h>

#define PUT_MS 40

/* A number or a boolean, which is all that these keys hold. */
typedef struct { enum { V_NONE, V_NUM, V_BOOL } t; double v; } val_t;
static const val_t NONE = { V_NONE, 0 };

/* A key that lines read. Those of this engine are in its cache; every other one is followed (main.c source_follow). */
typedef struct source {
    char       *key;
    int         refs, own;
    int         waits;         /* it was never read so far */
    yyjson_doc *doc;           /* its value now, NULL for none */
    uint64_t    rev;
    z_owned_subscriber_t sub;
    struct source *next;
} source_t;

/* What the `in` of a record names: a value, or a field of one, and what it is while there is none. */
typedef struct {
    const char *name, *path;
    source_t   *of;            /* NULL: no address of a value */
    yyjson_val *def;
} input_t;

/* What a playback does to one key. */
typedef struct line {
    char  *key;
    val_t  value;              /* the fixed one, or with `worked`: */
    int    worked;
    formula_t  *formula;
    int         from;          /* without one, the input that it takes its value from, */
    yyjson_val *scale, *table, *other;     /* as it is, onto another range, or by a table (`other`: what is not in it) */
    val_t  entry;           /* what the key had when the playback was started again */
    val_t  hand;            /* stands in for `value` */
    double released;        /* let go here alone at this time; INFINITY: not */
    struct line *next;
} line_t;

typedef struct play {
    char    *id;            /* "<ext>/<name>" */
    uint64_t rev, level_rev;
    int64_t  heard;         /* mono_us of the last sample */
    char    *text;          /* its record, NULL while there is none (its level may come first) */
    double   started, fade_in, fade_out, released;
    int      band;
    double   level;
    line_t  *lines;
    yyjson_doc *doc;        /* the record: the inputs and the lines point into it */
    input_t *in;
    int      n_in;
    struct play *next;
} play_t;

/* A key that is held, or that a playback has a line for. */
typedef struct hold {
    char    *key;
    int      held;
    val_t    under;         /* the value beneath, V_NONE: the key was not there */
    val_t    target;        /* what it was given last */
    int      put;           /* and KV has it */
    int64_t  put_at;
    struct hold *next;
} hold_t;

typedef struct { play_t *p; line_t *l; } on_t;

static source_t *g_sources;
static play_t *g_plays;     /* one for each id ever seen (a cue's, a rule's): `rev` tells a storage's older answer */
static hold_t *g_holds;
static int g_applying;      /* the change that is made now is the holds' own */

/* ── values and records ─────────────────────────────────────────────── */
static val_t val_of(yyjson_val *v)
{
    if (yyjson_is_num(v)) return (val_t){ V_NUM, yyjson_get_num(v) };
    if (yyjson_is_bool(v)) return (val_t){ V_BOOL, yyjson_get_bool(v) };
    return NONE;
}
static int same(val_t a, val_t b) { return a.t == b.t && a.v == b.v; }

static void val_text(val_t v, char *buf, size_t cap)
{
    if (v.t == V_BOOL) snprintf(buf, cap, "%s", v.v ? "true" : "false");
    else if (v.t == V_NUM) snprintf(buf, cap, "%.15g", v.v);
    else snprintf(buf, cap, "null");
}
static void add_val(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k, val_t v)
{
    if (v.t == V_BOOL) yyjson_mut_obj_add_bool(d, o, k, v.v != 0);
    else if (v.t == V_NUM && v.v == floor(v.v) && fabs(v.v) < 1e15) yyjson_mut_obj_add_sint(d, o, k, (int64_t)v.v);
    else if (v.t == V_NUM) yyjson_mut_obj_add_real(d, o, k, v.v);
}

static val_t kv_val(const char *key)
{
    entry_t *e = kv_find(key);
    return e && e->doc ? val_of(yyjson_doc_get_root(e->doc)) : NONE;
}
static void held_key(const char *key, char *buf, size_t cap) { snprintf(buf, cap, "held/%s", key); }

static yyjson_val *held_record(const char *key)
{
    char hk[160];
    held_key(key, hk, sizeof hk);
    entry_t *e = kv_find(hk);
    return e && e->doc ? yyjson_doc_get_root(e->doc) : NULL;
}

/* How a key may be held, from the manifest's "hold": 0 not at all, 1 with fades, 2 "mix": "switch". */
static int hold_kind(const char *key)
{
    prop_t p = schema_prop(key);
    yyjson_val *h = p.schema && !p.read_only ? yyjson_obj_get(p.schema, "hold") : NULL;
    if (!h || yyjson_is_null(h) || yyjson_is_false(h)) return 0;
    return !strcmp(jstr(h, "mix", ""), "switch") ? 2 : 1;
}

static val_t default_of(const char *key)
{
    prop_t p = schema_prop(key);
    return p.schema ? val_of(yyjson_obj_get(p.schema, "default")) : NONE;
}

static val_t checked(const char *key, yyjson_val *v, char *err, size_t errcap)
{
    int coerced;
    yyjson_doc *d = v ? schema_check(v, schema_prop(key).schema, 1, &coerced, err, errcap) : NULL;
    val_t out = d ? val_of(yyjson_doc_get_root(d)) : NONE;
    if (d) yyjson_doc_free(d);
    return out;
}

/* ── the order and the arithmetic (public/playback.js) ──────────────── */
static double release_of(const play_t *p, const line_t *l) { return fmin(p->released, l->released); }
static double end_of(const play_t *p, const line_t *l) { return release_of(p, l) + p->fade_out; }

static double progress(double at, double duration, double now)
{
    return now < at ? 0 : duration > 0 ? fmin(1, (now - at) / duration) : 1;
}

static int cmp_on(const void *a, const void *b)
{
    const play_t *x = ((const on_t *)a)->p, *y = ((const on_t *)b)->p;
    if (x->band != y->band) return x->band - y->band;
    if (x->started != y->started) return x->started < y->started ? -1 : 1;
    return strcmp(x->id, y->id);
}

/* The playbacks that have begun on a key and are not over there, the topmost last. */
#define MAX_ON 64
static int on_key(const char *key, double now, on_t *out)
{
    int n = 0;
    for (play_t *p = g_plays; p; p = p->next) {
        if (!p->text) continue;
        for (line_t *l = p->lines; l; l = l->next) {
            if (strcmp(l->key, key) || (now < p->started && l->entry.t == V_NONE) || now >= end_of(p, l)) continue;
            if (n < MAX_ON) out[n++] = (on_t){ p, l };
        }
    }
    qsort(out, (size_t)n, sizeof *out, cmp_on);
    return n;
}

/* ── what a line is worked out from ─────────────────────────────────── */
/* A field of a value: "a.b" of { a: { b } }, "1" of a list. */
static yyjson_val *field_at(yyjson_val *v, const char *path)
{
    while (v && path && *path) {
        size_t n = strcspn(path, ".");
        char *end;
        unsigned long i = strtoul(path, &end, 10);
        v = yyjson_is_obj(v) ? yyjson_obj_getn(v, path, n) : yyjson_is_arr(v) && end == path + n ? yyjson_arr_get(v, i) : NULL;
        path += path[n] ? n + 1 : n;
    }
    return v;
}

static fval_t input_value(const input_t *in)
{
    entry_t *e = in->of && in->of->own ? kv_find(in->of->key) : NULL;
    yyjson_doc *d = e ? e->doc : in->of ? in->of->doc : NULL;
    yyjson_val *v = d ? field_at(yyjson_doc_get_root(d), in->path) : NULL;
    return fval_of(v ? v : in->def);
}

/* The value that a line puts over `under`; V_NONE when something it reads is missing: then it changes nothing. */
static val_t line_value(const play_t *p, const line_t *l, val_t under, double now)
{
    if (!l->worked) return l->value;
    fval_t v;
    if (l->formula) {
        fval_t values[p->n_in + 2];
        for (int i = 0; i < p->n_in; i++) values[i] = input_value(&p->in[i]);
        values[p->n_in] = under.t == V_NUM ? fval_num(under.v) : (fval_t){ .t = under.t == V_BOOL ? F_BOOL : F_NONE, .n = under.v };
        values[p->n_in + 1] = fval_num(fmax(0, now - p->started) / 1000);
        v = formula_run(l->formula, values);
    } else {
        v = input_value(&p->in[l->from]);
        if (l->scale) {
            yyjson_val *a = yyjson_obj_get(l->scale, "in"), *b = yyjson_obj_get(l->scale, "out"), *digits = yyjson_obj_get(l->scale, "digits");
            double x = formula_scale(fval_to_num(v), yyjson_get_num(yyjson_arr_get(a, 0)), yyjson_get_num(yyjson_arr_get(a, 1)),
                                     yyjson_get_num(yyjson_arr_get(b, 0)), yyjson_get_num(yyjson_arr_get(b, 1)));
            v = fval_num(yyjson_is_num(digits) ? formula_round(x, yyjson_get_num(digits)) : x);
        } else if (l->table && v.t != F_NONE) {
            size_t i, n;
            yyjson_val *row, *found = l->other;
            yyjson_arr_foreach(l->table, i, n, row)
                if (fval_equal(v, fval_of(yyjson_arr_get(row, 0)))) { found = yyjson_arr_get(row, 1); break; }
            v = fval_of(found);
        }
    }
    if (v.t == F_BOOL) return (val_t){ V_BOOL, v.n };
    double x = fval_to_num(v);
    return isfinite(x) ? (val_t){ V_NUM, x } : NONE;
}

static val_t resolve(val_t under, const on_t *on, int n, double now, int kind)
{
    val_t v = under;
    for (int i = 0; i < n; i++) {
        const play_t *p = on[i].p;
        const line_t *l = on[i].l;
        double end = release_of(p, l), fall = isinf(end) ? 1 : 1 - progress(end, p->fade_out, now);
        int hand = l->hand.t != V_NONE, entry = l->entry.t != V_NONE;
        if (fall <= 0 || (!hand && !entry && p->level <= 0)) continue;
        val_t own = hand ? l->hand : line_value(p, l, v, now);
        if (own.t == V_NONE) continue;
        if (kind == 2 || v.t != V_NUM || own.t != V_NUM) {
            if (now < end) v = entry && now < p->started ? l->entry : own;
            continue;
        }
        double risen = own.v;
        if (!hand) {
            double steady = v.v + (own.v - v.v) * p->level, from = l->entry.t == V_NUM ? l->entry.v : v.v;
            double rise = progress(p->started, p->fade_in, fmin(now, end));
            risen = rise >= 1 ? steady : from + (steady - from) * rise;
        }
        v.v = fall >= 1 ? risen : v.v + (risen - v.v) * fall;
    }
    return v;
}

static int is_moving(const play_t *p, const line_t *l, double now)
{
    double end = release_of(p, l);
    if (now >= end) return now < end + p->fade_out;
    return l->hand.t == V_NONE && now < p->started + p->fade_in;
}

/* ── held/<key> ─────────────────────────────────────────────────────── */
static hold_t *hold_of(const char *key, int create)
{
    for (hold_t *h = g_holds; h; h = h->next) if (!strcmp(h->key, key)) return h;
    if (!create) return NULL;
    hold_t *h = calloc(1, sizeof *h);
    h->key = strdup(key);
    h->next = g_holds;
    return g_holds = h;
}

/* Writes a key's record as it is now: with `on`, the playbacks that hold it, or without one, only what was let go. */
static void write_held(hold_t *h, const on_t *on, int n)
{
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d), *hands = yyjson_mut_obj(d), *released = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    if (n) {
        add_val(d, o, "under", h->under);
        yyjson_mut_val *by = yyjson_mut_arr(d);
        for (int i = 0; i < n; i++) yyjson_mut_arr_add_strcpy(d, by, on[i].p->id);
        yyjson_mut_obj_add_val(d, o, "by", by);
    }
    for (play_t *p = g_plays; p; p = p->next)
        for (line_t *l = p->text ? p->lines : NULL; l; l = l->next) {
            if (strcmp(l->key, h->key)) continue;
            if (n && l->hand.t != V_NONE) {
                yyjson_mut_val *one = yyjson_mut_obj(d);
                add_val(d, one, "of", (val_t){ V_NUM, p->started });
                add_val(d, one, "value", l->hand);
                yyjson_mut_obj_add(hands, yyjson_mut_strcpy(d, p->id), one);
            }
            if (!isinf(l->released)) {
                yyjson_mut_val *one = yyjson_mut_obj(d);
                add_val(d, one, "of", (val_t){ V_NUM, p->started });
                add_val(d, one, "at", (val_t){ V_NUM, l->released });
                yyjson_mut_obj_add(released, yyjson_mut_strcpy(d, p->id), one);
            }
        }
    if (yyjson_mut_obj_size(hands)) yyjson_mut_obj_add_val(d, o, "hand", hands);
    if (yyjson_mut_obj_size(released)) yyjson_mut_obj_add_val(d, o, "released", released);
    char hk[160];
    held_key(h->key, hk, sizeof hk);
    entry_t *e = kv_find(hk);
    if (yyjson_mut_obj_size(o)) {
        char *json = yyjson_mut_write(d, 0, NULL), *had = e ? kv_json(e) : NULL;
        if (!had || strcmp(json, had)) kv_set(hk, yyjson_read(json, strlen(json), 0), kv_put_own(hk, json));
        free(had);
        free(json);
    } else if (e) {
        kv_delete_own(hk);
        kv_forget(hk);
    }
    yyjson_mut_doc_free(d);
}

/* Nothing that has begun holds the key any longer: it stays where it is. */
static void let_go(hold_t *h)
{
    double now = hub_now_ms();
    for (play_t *p = g_plays; p; p = p->next)
        for (line_t *l = p->text && p->started <= now ? p->lines : NULL; l; l = l->next)
            if (!strcmp(l->key, h->key)) l->released = 0;
    h->held = 0;
    h->under = NONE;
    write_held(h, NULL, 0);
}

/* ── a frame ────────────────────────────────────────────────────────── */
static void give(hold_t *h, val_t v, int moving)
{
    int64_t now = mono_us();
    int put = !moving || now - h->put_at >= PUT_MS * 1000;
    if (moving && v.t == V_NUM) v.v = round(v.v * 1e4) / 1e4;   /* finer than any fixture, and short in KV */
    if (same(v, h->target) && (h->put || !put)) return;
    char text[40], err[300] = "";
    int bad = 0;
    g_applying = 1;
    if (v.t == V_NONE) {
        rec_remove(h->key);
        put = 1;
    } else {
        val_text(v, text, sizeof text);
        bad = rec_hold(h->key, text, moving, put, err, sizeof err) < 0;
    }
    g_applying = 0;
    if (bad) {
        ERR_EVENT("failed", h->key, "%s", err);
        let_go(h);
        return;
    }
    h->target = v;
    h->put = put;
    if (put) h->put_at = now;
}

/* Whether a line for the key reads something that is still to be read, as after a start: the key stays as it is until then. */
static int waits(const char *key)
{
    for (play_t *p = g_plays; p; p = p->next)
        for (line_t *l = p->text ? p->lines : NULL; l; l = l->next)
            for (int i = 0; l->worked && i < p->n_in; i++)
                if (p->in[i].of && p->in[i].of->waits && !strcmp(l->key, key)) return 1;
    return 0;
}

static void step(hold_t *h, double now)
{
    if (waits(h->key)) return;
    on_t on[MAX_ON];
    int n = on_key(h->key, now, on);
    if (!n) {
        if (h->held) {      /* the last one is over: what was under it, and only then no record of it */
            give(h, h->under, 0);
            h->held = 0;
            h->under = NONE;
        }
        write_held(h, NULL, 0);
        return;
    }
    if (!h->held) {
        h->under = h->target = kv_val(h->key);
        h->put = 1;
        h->held = 1;
    }
    val_t base = h->under.t == V_NONE ? default_of(h->key) : h->under;
    int moving = 0, worked = 0;
    for (int i = 0; i < n; i++) {
        moving |= is_moving(on[i].p, on[i].l, now);
        worked |= on[i].l->worked && on[i].l->hand.t == V_NONE;
    }
    write_held(h, on, n);
    val_t v = resolve(base, on, n, now, hold_kind(h->key));
    if (worked && v.t != V_NONE) {      /* it may be out of the range, or no value of this key at all */
        char text[40], err[200] = "";
        val_text(v, text, sizeof text);
        yyjson_doc *d = yyjson_read(text, strlen(text), 0);
        v = checked(h->key, yyjson_doc_get_root(d), err, sizeof err);
        yyjson_doc_free(d);
        if (v.t == V_NONE) {
            ERR_EVENT("invalid", h->key, "%s: %s", h->key, err);
            let_go(h);
            return;
        }
    }
    give(h, v, moving || worked);
}

void holds_frame(void)
{
    if (!g_holds) return;
    double now = hub_now_ms();
    /* playbacks whose time has come and those that are over, everything in between */
    for (hold_t *h = g_holds; h; h = h->next) step(h, now);
    for (hold_t **at = &g_holds; *at;) {
        hold_t *h = *at;
        int used = h->held;
        for (play_t *p = g_plays; p && !used; p = p->next)
            for (line_t *l = p->text ? p->lines : NULL; l && !used; l = l->next) used = !strcmp(l->key, h->key);
        if (used) { at = &h->next; continue; }
        *at = h->next;
        free(h->key);
        free(h);
    }
}

/* ── somebody else's change of a key ────────────────────────────────── */
void holds_hand(const char *key)
{
    hold_t *h = g_applying ? NULL : hold_of(key, 0);
    if (!h || !h->held) return;
    double now = hub_now_ms();
    on_t on[MAX_ON];
    int n = on_key(key, now, on), top = n - 1;
    while (top >= 0 && now >= release_of(on[top].p, on[top].l)) top--;
    val_t v = kv_val(key);
    if (top < 0 || v.t == V_NONE) return let_go(h);
    for (int i = top + 1; i < n; i++) on[i].l->released = 0;
    on[top].l->hand = v;
    h->target = v;
    h->put = 1;
    write_held(h, on, top + 1);
}

/* A set request on held/<key>: NULL `json` lets go of what holds it, each with its own fade out; a merge of { under } changes
   the value beneath. Returns NULL with the record (*out, malloc'd JSON) and its revision, or the refusal's code. */
const char *holds_set(const char *hk, const char *json, int merge, int check, char **out, uint64_t *rev, char *err, size_t errcap)
{
    const char *key = hk + strlen("held/");
    hold_t *h = hold_of(key, 0);
    *out = NULL;
    *rev = 0;
    if (check) { snprintf(err, errcap, "%s takes neither check nor create", hk); return "unsupported"; }
    if (!h || !h->held) { snprintf(err, errcap, "%s is not held", key); return "not-found"; }
    double now = hub_now_ms();
    on_t on[MAX_ON];
    int n = on_key(key, now, on);
    if (!json) {
        for (int i = 0; i < n; i++) if (now < release_of(on[i].p, on[i].l)) on[i].l->released = now;
    } else {
        yyjson_doc *d = yyjson_read(json, strlen(json), 0);
        yyjson_val *root = d ? yyjson_doc_get_root(d) : NULL, *under = yyjson_is_obj(root) ? yyjson_obj_get(root, "under") : NULL;
        if (!merge || !under || yyjson_obj_size(root) != 1) {
            if (d) yyjson_doc_free(d);
            snprintf(err, errcap, "%s takes a merge of { under }, or delete", hk);
            return "unsupported";
        }
        char why[200] = "";
        val_t v = checked(key, under, why, sizeof why);
        yyjson_doc_free(d);
        if (v.t == V_NONE) { snprintf(err, errcap, "%s: under: %s", hk, why); return "invalid"; }
        h->under = v;
    }
    write_held(h, on, n);
    step(h, now);
    entry_t *e = kv_find(hk);
    *out = kv_json(e);
    *rev = e ? e->rev : kv_gone_rev(hk);
    return NULL;
}

/* ── the keys that lines read ───────────────────────────────────────── */
static void set_source(source_t *s, const char *json)
{
    if (s->doc) yyjson_doc_free(s->doc);
    s->doc = json ? yyjson_read(json, strlen(json), 0) : NULL;
}

/* A sample of a key that is followed (json NULL: deleted), or an answer to source_ask. */
void holds_source(const char *key, const char *json, uint64_t rev)
{
    source_t *s = g_sources;
    while (s && strcmp(s->key, key)) s = s->next;
    if (!s || s->own || (rev && rev < s->rev)) return;
    s->rev = rev;
    set_source(s, json);
}

/* All that was stored of a key has come. */
void holds_sourced(const char *key)
{
    for (source_t *s = g_sources; s; s = s->next) if (!strcmp(s->key, key)) s->waits = 0;
}

static source_t *source_get(const char *key, size_t len)
{
    source_t *s = g_sources;
    while (s && (strlen(s->key) != len || memcmp(s->key, key, len))) s = s->next;
    if (!s) {
        s = calloc(1, sizeof *s);
        s->key = strndup(key, len);
        s->own = !strncmp(s->key, "dmx/", 4) && !strstr(s->key, "/@");
        if (!s->own && source_follow(s->key, &s->sub) < 0) {
            free(s->key);
            free(s);
            return NULL;
        }
        s->next = g_sources;
        g_sources = s;
        s->waits = !s->own && source_ask(s->key);
    }
    s->refs++;
    return s;
}

static void source_drop(source_t *s)
{
    if (!s || --s->refs) return;
    source_t **at = &g_sources;
    while (*at != s) at = &(*at)->next;
    *at = s->next;
    if (!s->own) z_undeclare_subscriber(z_move(s->sub));
    set_source(s, NULL);
    free(s->key);
    free(s);
}

/* The inputs of a record; one whose address names no value (a command, several keys) is missing. */
static input_t *read_inputs(yyjson_val *in, int *count)
{
    size_t i, n;
    yyjson_val *k, *v;
    input_t *out = calloc(yyjson_obj_size(in) + 1, sizeof *out);
    *count = 0;
    if (!yyjson_is_obj(in)) return out;
    yyjson_obj_foreach(in, i, n, k, v) {
        input_t *one = &out[(*count)++];
        const char *address = yyjson_get_str(yyjson_is_arr(v) ? yyjson_arr_get(v, 0) : v);
        one->name = yyjson_get_str(k);
        one->def = yyjson_is_arr(v) ? yyjson_arr_get(v, 1) : NULL;
        size_t len = address ? strcspn(address, "#") : 0;
        if (!len || len > 200 || strcspn(address, "*?$") < len || strstr(address, "/@command/")) continue;
        one->path = address[len] ? address + len + 1 : NULL;
        one->of = source_get(address, len);
    }
    return out;
}

/* ── the playbacks of the show ──────────────────────────────────────── */
static void free_lines(line_t *l)
{
    while (l) {
        line_t *next = l->next;
        formula_free(l->formula);
        free(l->key);
        free(l);
        l = next;
    }
}

static line_t *find_line(line_t *l, const char *key)
{
    while (l && strcmp(l->key, key)) l = l->next;
    return l;
}

/* Whether a playback is one of those that hold a key, by its record. */
static int holds_it(const char *key, const char *id)
{
    size_t i, n;
    yyjson_val *one, *by = yyjson_obj_get(held_record(key), "by");
    yyjson_arr_foreach(by, i, n, one) if (yyjson_is_str(one) && !strcmp(yyjson_get_str(one), id)) return 1;
    return 0;
}

/* What a line is worked out from, into *l. 0, or -1 with the reason. */
static int read_conversion(const play_t *p, yyjson_val *one, line_t *l, char *why, size_t cap)
{
    const char *formula = jstr(one, "formula", NULL), *from = jstr(one, "from", "");
    l->worked = 1;
    if (yyjson_obj_get(one, "text")) { snprintf(why, cap, "a text is no value of it"); return -1; }
    if (formula) {
        const char *names[p->n_in + 2];
        for (int i = 0; i < p->n_in; i++) names[i] = p->in[i].name;
        names[p->n_in] = "under";
        names[p->n_in + 1] = "t";
        l->formula = formula_compile(formula, names, p->n_in + 2, why, cap);
        return l->formula ? 0 : -1;
    }
    while (l->from < p->n_in && strcmp(p->in[l->from].name, from)) l->from++;
    if (l->from == p->n_in) { snprintf(why, cap, "no source is named \"%s\"", from); return -1; }
    l->scale = yyjson_obj_get(one, "scale");
    l->table = yyjson_obj_get(one, "table");
    l->other = yyjson_obj_get(one, "else");
    if (l->scale && (yyjson_arr_size(yyjson_obj_get(l->scale, "in")) != 2 || yyjson_arr_size(yyjson_obj_get(l->scale, "out")) != 2)) {
        snprintf(why, cap, "scale takes { in: [from, to], out: [from, to] }");
        return -1;
    }
    return 0;
}

/* The lines of a record that are for keys of this engine and can be held; `said`: the others were reported before. */
static line_t *read_lines(const play_t *p, yyjson_val *then, int said)
{
    line_t *lines = NULL;
    size_t i, n;
    yyjson_val *one;
    yyjson_arr_foreach(then, i, n, one) {
        const char *key = jstr(one, "to", "");
        if (strncmp(key, "dmx/", 4) || strlen(key) > 120) continue;
        char why[200] = "it cannot be held";
        const char *code = "unsupported";
        line_t *l = calloc(1, sizeof *l);
        int bad = !hold_kind(key);
        if (!bad) {
            yyjson_val *value = yyjson_obj_get(one, "value");
            code = "invalid";
            if (value) l->value = checked(key, value, why, sizeof why);
            bad = value ? l->value.t == V_NONE : read_conversion(p, one, l, why, sizeof why) < 0;
            for (int k = 0; !bad && l->worked && k < p->n_in; k++) {
                if (!p->in[k].of || strcmp(p->in[k].of->key, key)) continue;
                snprintf(why, sizeof why, "it cannot be worked out from itself: under is the value beneath");
                bad = 1;
            }
        }
        if (bad) {
            if (!said) ERR_EVENT(code, key, "playback/%s: %s: %s", p->id, key, why);
            free_lines(l);
            continue;
        }
        l->key = strdup(key);
        l->released = INFINITY;
        for (line_t **at = &lines; *at; at = &(*at)->next) {    /* the last line for a key counts */
            if (strcmp((*at)->key, key)) continue;
            line_t *first = *at;
            *at = first->next;
            first->next = NULL;
            free_lines(first);
            break;
        }
        l->next = lines;
        lines = l;
        /* what applies to this key alone, unless the playback was started anew since */
        yyjson_val *held = held_record(key), *hand = yyjson_obj_get(yyjson_obj_get(held, "hand"), p->id);
        yyjson_val *released = yyjson_obj_get(yyjson_obj_get(held, "released"), p->id);
        if (jnum(hand, "of", -1) == p->started) l->hand = val_of(yyjson_obj_get(hand, "value"));
        if (jnum(released, "of", -1) == p->started) l->released = jnum(released, "at", 0);
    }
    return lines;
}

static void set_record(play_t *p, const char *json)
{
    yyjson_doc *d = json ? yyjson_read(json, strlen(json), 0) : NULL;
    yyjson_val *r = d ? yyjson_doc_get_root(d) : NULL, *started = yyjson_is_obj(r) ? yyjson_obj_get(r, "startedAt") : NULL;
    yyjson_val *then = started ? yyjson_obj_get(r, "then") : NULL;
    double was = p->text ? p->started : NAN;
    line_t *old = p->lines;
    yyjson_doc *old_doc = p->doc;
    input_t *old_in = p->in;
    int old_n = p->n_in;
    p->doc = NULL;
    p->in = NULL;
    p->n_in = 0;
    p->lines = NULL;
    if (!yyjson_is_num(started) || !yyjson_is_arr(then)) {
        free(p->text);
        p->text = NULL;
        if (d) yyjson_doc_free(d);
        goto done;
    }
    p->doc = d;
    p->in = read_inputs(yyjson_obj_get(r, "in"), &p->n_in);     /* before the old ones go, so what both read is followed on */
    p->started = yyjson_get_num(started);
    p->fade_in = fmax(0, jnum(r, "fadeIn", 0)) * 1000;               /* seconds in the record; ms here, as the clock */
    p->fade_out = fmax(0, jnum(r, "fadeOut", 0)) * 1000;
    p->released = jnum(r, "releasedAt", INFINITY);
    p->band = strcmp(jstr(r, "band", "cue"), "auto") != 0;
    p->lines = read_lines(p, then, p->text && was == p->started);
    for (line_t *l = p->lines; l; l = l->next) {
        line_t *had = find_line(old, l->key);
        hold_t *h = hold_of(l->key, 1);
        if (!had) continue;
        /* started again while it holds: it goes on from what the key has */
        if (was == p->started) l->entry = had->entry;
        else if (h->held && holds_it(l->key, p->id)) l->entry = h->target;
    }
    free(p->text);
    p->text = strdup(json);
done:
    free_lines(old);
    for (int i = 0; i < old_n; i++) source_drop(old_in[i].of);
    free(old_in);
    if (old_doc) yyjson_doc_free(old_doc);
}

void holds_playback(const char *key, const char *json, uint64_t rev)
{
    /* playback/<ext>/<name>[/level] */
    const char *id = key + strlen("playback/"), *a = strchr(id, '/'), *b = a ? strchr(a + 1, '/') : NULL;
    if (!a || (b && strcmp(b, "/level"))) return;
    size_t len = b ? (size_t)(b - id) : strlen(id);
    play_t *p = g_plays;
    while (p && (strlen(p->id) != len || memcmp(p->id, id, len))) p = p->next;
    if (!p) {
        if (!json) return;
        p = calloc(1, sizeof *p);
        p->id = malloc(len + 1);
        memcpy(p->id, id, len);
        p->id[len] = 0;
        p->level = 1;
        p->next = g_plays;
        g_plays = p;
    }
    uint64_t *seen = b ? &p->level_rev : &p->rev;
    p->heard = mono_us();
    if (rev && rev < *seen) return;     /* a storage's older answer */
    *seen = rev;
    if (b) {
        char *end;
        double v = json ? strtod(json, &end) : 1;
        p->level = json && (end == json || !isfinite(v)) ? 1 : fmin(1, fmax(0, v));
    } else set_record(p, json);
}

/* What the storages hold, read at `at` (mono_us), after a start and whenever a hub is back. `only`: one that is not there and was
   heard of long before is gone. */
void holds_playbacks(const char *list, size_t len, int only, int64_t at)
{
    for (const char *k = list; k && k < list + len;) {
        char *end;
        uint64_t rev = strtoull(k, &end, 10);
        const char *key = end + 1, *json = key + strlen(key) + 1;
        holds_playback(key, json, rev);
        k = json + strlen(json) + 1;
    }
    for (play_t *p = only ? g_plays : NULL; p; p = p->next)
        if (p->text && p->heard < at - 1000000) set_record(p, NULL);
    for (source_t *s = g_sources; s; s = s->next) if (!s->own) source_ask(s->key);  /* what changed while there was none */
}

/* Before the session goes. */
void holds_stop(void)
{
    for (play_t *p = g_plays; p; p = p->next) set_record(p, NULL);
}

/* After the show is read: what was held when the last engine stopped is held on. */
static void restore_one(entry_t *e, void *arg)
{
    (void)arg;
    const char *key = e->key + strlen("held/");
    yyjson_val *r = e->doc ? yyjson_doc_get_root(e->doc) : NULL;
    if (!yyjson_obj_get(r, "by")) return;
    hold_t *h = hold_of(key, 1);
    h->held = 1;
    h->under = val_of(yyjson_obj_get(r, "under"));
    h->target = kv_val(key);
    h->put = 1;
}
void holds_restore(void) { kv_each("held/dmx/", restore_one, NULL); }
