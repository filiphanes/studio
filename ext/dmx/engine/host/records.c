/* records.c — KV keys ↔ the show model (see host.h, ext/dmx/README.md).
 *
 * One record per show object, compared with the previous one so only changed
 * fields are written (a renamed fixture does not recompile). Live keys apply at
 * once. A record that is refused is rolled back (the previous record re-applied,
 * or the new object deleted), reported as event/dmx/error and put back in KV with
 * compare-and-set. */
#include "host.h"
#include "artnet.h"

#include <math.h>
#include <stdarg.h>

/* ── keys ───────────────────────────────────────────────────────────── */
typedef enum {
    K_NONE, K_BAD,
    K_FAMILY, K_CT, K_FT, K_FIX, K_GROUP, K_PRESET, K_EFFECT, K_CL, K_CUE, K_IFACE,
    K_GROUP_MASTER, K_CL_LEVEL, K_CL_CURRENT, K_EFFECT_LEVEL, K_PROG,
    K_GM, K_BLACKOUT, K_BPM, K_TC_SOURCE, K_TC_FPS, K_TC_RUNNING, K_TC_POSITION,
    K_CL_LIVE, K_EFFECT_LIVE, K_TC_LIVE, K_STATUS
} kind_t;

typedef struct {
    kind_t   k;
    dmx_id_t id;       /* object id (cuelist of a cue, fixture of a programmer value) */
    double   cue;      /* cue id */
    int      sub;      /* programmer subfixture */
    dmx_id_t ct;       /* programmer channel type */
} rkey_t;

static int seg_is(const char *s, size_t n, const char *lit)
{
    return strlen(lit) == n && !memcmp(s, lit, n);
}

static rkey_t parse_key(const char *key)
{
    rkey_t r = { K_NONE, 0, 0, 0, 0 };
    const char *seg[8];
    size_t len[8];
    int n = 0;
    for (const char *p = key; n < 8;) {
        const char *e = strchr(p, '/');
        seg[n] = p;
        len[n++] = e ? (size_t)(e - p) : strlen(p);
        if (!e) break;
        p = e + 1;
    }
    if (n < 2 || !seg_is(seg[0], len[0], "dmx")) return r;
#define IS(i, lit) (n > (i) && seg_is(seg[i], len[i], lit))
    if (n == 2) {
        if (IS(1, "gm")) r.k = K_GM;
        else if (IS(1, "blackout")) r.k = K_BLACKOUT;
        else if (IS(1, "bpm")) r.k = K_BPM;
        else if (IS(1, "status")) r.k = K_STATUS;
        return r;
    }
    if (IS(1, "timecode") && n == 3) {
        r.k = IS(2, "source") ? K_TC_SOURCE : IS(2, "fps") ? K_TC_FPS : IS(2, "running") ? K_TC_RUNNING
            : IS(2, "position") ? K_TC_POSITION : IS(2, "live") ? K_TC_LIVE : K_NONE;
        return r;
    }
    if (IS(1, "programmer")) {
        if (n != 5) return r;
        r.id = seg_id(seg[2], len[2]);
        r.ct = seg_id(seg[4], len[4]);
        int sub = -1;
        if (len[3] && len[3] < 4) {
            sub = 0;
            for (size_t i = 0; i < len[3]; i++) {
                if (seg[3][i] < '0' || seg[3][i] > '9') { sub = -1; break; }
                sub = sub * 10 + (seg[3][i] - '0');
            }
        }
        r.sub = sub;
        r.k = (r.id && r.ct && sub >= 0 && sub <= 255) ? K_PROG : K_BAD;
        return r;
    }
    if (IS(1, "cue")) {
        if (n != 4) return r;
        r.id = seg_id(seg[2], len[2]);
        char tmp[32];
        if (len[3] >= sizeof tmp || !len[3]) { r.k = K_BAD; return r; }
        memcpy(tmp, seg[3], len[3]);
        tmp[len[3]] = 0;
        char *end;
        r.cue = strtod(tmp, &end);
        r.k = (r.id && !*end && tmp[0] != '+' && tmp[0] != '-' && r.cue > 0 && r.cue < 1e6) ? K_CUE : K_BAD;
        return r;
    }
    if (n != 3 && n != 4) return r;
    dmx_id_t id = seg_id(seg[2], len[2]);
    r.id = id;
    kind_t k = K_NONE;
    if (n == 3) {
        k = IS(1, "family") ? K_FAMILY : IS(1, "channel-type") ? K_CT : IS(1, "fixture-type") ? K_FT
          : IS(1, "fixture") ? K_FIX : IS(1, "group") ? K_GROUP : IS(1, "preset") ? K_PRESET
          : IS(1, "effect") ? K_EFFECT : IS(1, "cuelist") ? K_CL
          : IS(1, "interface") ? K_IFACE : K_NONE;
    } else {
        k = IS(1, "group") && IS(3, "master") ? K_GROUP_MASTER
          : IS(1, "cuelist") && IS(3, "level") ? K_CL_LEVEL
          : IS(1, "cuelist") && IS(3, "current") ? K_CL_CURRENT
          : IS(1, "cuelist") && IS(3, "live") ? K_CL_LIVE
          : IS(1, "effect") && IS(3, "level") ? K_EFFECT_LEVEL
          : IS(1, "effect") && IS(3, "live") ? K_EFFECT_LIVE : K_NONE;
    }
#undef IS
    if (k == K_NONE) return r;
    r.k = id ? k : K_BAD;
    return r;
}

/* The keys dmx-host writes on its own: no request may set them. */
static int rec_is_output(kind_t k)
{ return k == K_CL_LIVE || k == K_EFFECT_LIVE || k == K_TC_LIVE || k == K_STATUS; }

int rec_rank(const char *key)
{
    switch (parse_key(key).k) {
    case K_FAMILY: return 1;
    case K_CT: return 2;
    case K_FT: return 3;
    case K_FIX: return 4;
    case K_GROUP: return 5;
    case K_PRESET: return 6;
    case K_EFFECT: return 8;
    case K_CL: return 9;
    case K_CUE: return 10;
    case K_IFACE: return 11;
    case K_TC_SOURCE: return 19;
    case K_CL_CURRENT: return 30;
    case K_CL_LIVE: case K_EFFECT_LIVE: case K_TC_LIVE: case K_STATUS: return 40;
    default: return 20;
    }
}

/* ── records into the model ─────────────────────────────────────────── */
static char g_err[256];
static int g_failed;

static const char *P(const char *fmt, ...)
{
    static char buf[4][160];
    static int at;
    char *b = buf[at++ % 4];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(b, sizeof buf[0], fmt, ap);
    va_end(ap);
    return b;
}

static void failf(const char *fmt, ...)
{
    if (g_failed) return;
    g_failed = 1;
    va_list ap_;
    va_start(ap_, fmt);
    vsnprintf(g_err, sizeof g_err, fmt, ap_);
    va_end(ap_);
}

static yyjson_val *F(yyjson_val *o, const char *k) { return o ? yyjson_obj_get(o, k) : NULL; }
static int changed(yyjson_val *o, yyjson_val *n, const char *k)
{
    yyjson_val *a = F(o, k), *b = F(n, k);
    if (!a || !b) return a != b;
    return !yyjson_equals(a, b);
}
static double N(yyjson_val *o, const char *k) { return jnum(o, k, 0); }
static long long I(yyjson_val *o, const char *k) { return jint(o, k, 0); }
static int B(yyjson_val *o, const char *k) { return jbool(o, k, 0); }
static const char *S(yyjson_val *o, const char *k) { return jstr(o, k, ""); }

/* Take a field of `n` over where it differs from `o` (NULL: every field): 1 when it did. */
#define NUM(dst, k)  (changed(o, n, k) ? ((dst) = (float)N(n, k), 1) : 0)
#define INT(dst, k)  (changed(o, n, k) ? ((dst) = I(n, k), 1) : 0)
#define BOOL(dst, k) (changed(o, n, k) ? ((dst) = B(n, k), 1) : 0)
#define STR(dst, k)  (changed(o, n, k) ? (snprintf(dst, sizeof(dst), "%s", S(n, k)), 1) : 0)
#define INT_IN(dst, k, lo, hi) (changed(o, n, k) && in_range(n, k, lo, hi) ? ((dst) = I(n, k), 1) : 0)
#define NAME(k, names) name_at(names, sizeof names / sizeof *names, k, S(n, k))
#define ENUM(dst, k, names) (changed(o, n, k) && NAME(k, names) >= 0 ? ((dst) = NAME(k, names), 1) : 0)

/* The words of the records, each at the value of its enum in dmx_show.h / dmxe.h. */
static const char *const BLENDS[] = { [DMX_BLEND_LTP] = "ltp", [DMX_BLEND_HTP] = "htp", [DMX_BLEND_MIN] = "min", [DMX_BLEND_MULT] = "mult" };
static const char *const CL_MODES[] = { [DMX_CL_NORMAL] = "normal", [DMX_CL_CHASER] = "chaser", [DMX_CL_SOLO] = "solo", [DMX_CL_OVERRIDE] = "override" };
static const char *const TRACKS[] = { [DMX_TRACK_NONE] = "none", [DMX_TRACK_CUELIST] = "cuelist", [DMX_TRACK_CALL] = "call" };
static const char *const RESOLUTIONS[] = { [DMX_RES_8BIT] = "8bit", [DMX_RES_16BIT] = "16bit" };
static const char *const TARGETS[] = { [DMX_SEL_FIXTURE] = "fixture", [DMX_SEL_GROUP] = "group" };
static const char *const EFF_MODES[] = { [DMX_EFF_RELATIVE] = "relative", [DMX_EFF_ABSOLUTE] = "absolute", [DMX_EFF_ATTRACTED] = "attracted", [DMX_EFF_SCALE] = "scale" };
static const char *const EFF_DIRS[] = { [DMX_EFF_FORWARD] = "forward", [DMX_EFF_BACKWARD] = "backward", [DMX_EFF_BOUNCE] = "bounce", [DMX_EFF_STILL] = "still" };
static const char *const EFF_COLORS[] = { [DMX_EFF_NO_COLOR] = "none", [DMX_EFF_RED] = "red", [DMX_EFF_GREEN] = "green", [DMX_EFF_BLUE] = "blue", [DMX_EFF_WHITE] = "white", [DMX_EFF_LEVEL] = "level" };
static const char *const CURVES[] = {
    [DMXE_CURVE_SMOOTH] = "smooth", [DMXE_CURVE_SINE] = "sine", [DMXE_CURVE_TRIANGLE] = "triangle", [DMXE_CURVE_RAMP] = "ramp",
    [DMXE_CURVE_SQUARE] = "square", [DMXE_CURVE_COSINE] = "cosine", [DMXE_CURVE_RAMP_DOWN] = "ramp-down", [DMXE_CURVE_BOUNCE] = "bounce",
    [DMXE_CURVE_RANDOM] = "random", [DMXE_CURVE_NOISE] = "noise", [DMXE_CURVE_SQUARE_PWM] = "square-pwm",
};
static const char *const PROTOCOLS[] = { "artnet", "sacn", "both" };

static int name_at(const char *const *names, size_t count, const char *k, const char *name)
{
    for (size_t i = 0; i < count; i++) if (names[i] && !strcmp(names[i], name)) return (int)i;
    failf("%s: unknown value \"%s\"", k, name);
    return -1;
}

static int in_range(yyjson_val *n, const char *k, long long lo, long long hi)
{
    long long v = I(n, k);
    if (v < lo || v > hi) failf("%s %lld is out of range (%lld..%lld)", k, v, lo, hi);
    return v >= lo && v <= hi;
}

static dmx_show_t *SHOW(void) { return tree_show(H.tree); }

/* A cue id as it is in a key ("2", "1.5"). */
static const char *cue_str(double c)
{
    static char buf[4][32];
    static int at;
    char *b = buf[at++ % 4];
    if (c == floor(c)) snprintf(b, 32, "%lld", (long long)c);
    else snprintf(b, 32, "%.6g", c);
    return b;
}

/* A cue's values: set what is new or changed, delete what the model has and
   the record no longer lists. Both lists sorted, so a full show's cue is one
   walk over them. `model` is a copy. */
typedef struct { chan_val_t v; size_t at; } listed_t;

static int cmp_channel(const chan_val_t *a, const chan_val_t *b)
{
    if (a->fixture_id != b->fixture_id) return a->fixture_id < b->fixture_id ? -1 : 1;
    if (a->sub_id != b->sub_id) return a->sub_id < b->sub_id ? -1 : 1;
    return a->channel_type == b->channel_type ? 0 : a->channel_type < b->channel_type ? -1 : 1;
}

static int cmp_listed(const void *a, const void *b)
{
    const listed_t *x = a, *y = b;
    int c = cmp_channel(&x->v, &y->v);
    return c ? c : x->at < y->at ? -1 : 1;
}

static void apply_values(dmx_id_t cl, float cue, yyjson_val *nv, const chan_val_t *model, int n_model)
{
    dmx_show_t *Sh = SHOW();
    int edits = 0;
    size_t n = yyjson_arr_size(nv), i, cnt;
    listed_t *list = malloc(sizeof *list * (n + 1));
    if (!list) return failf("out of memory");
    yyjson_val *v;
    yyjson_arr_foreach(nv, i, cnt, v)
        list[i] = (listed_t){ { (dmx_id_t)I(v, "fixtureId"), (int)I(v, "subId"), (dmx_id_t)I(v, "channelType"), (float)N(v, "value") }, i };
    qsort(list, n, sizeof *list, cmp_listed);
    int k = 0;
    for (i = 0; i <= n; i++) {
        if (i + 1 < n && !cmp_channel(&list[i].v, &list[i + 1].v)) continue;   /* listed twice: the last one counts */
        const chan_val_t *want = i < n ? &list[i].v : NULL;
        for (; k < n_model && (!want || cmp_channel(&model[k], want) < 0); k++, edits++)
            if (dmx_show_cue_del_entry(Sh, cl, cue, model[k].fixture_id, model[k].sub_id, model[k].channel_type)) failf("%s", dmx_show_error(Sh));
        if (!want) break;
        int same = k < n_model && !cmp_channel(&model[k], want);
        if (!same || model[k].value != want->value) {
            if (dmx_show_cue_set(Sh, cl, cue, want->fixture_id, want->sub_id, want->channel_type, want->value)) failf("%s", dmx_show_error(Sh));
            edits++;
        }
        k += same;
    }
    if (edits) {
        dmx_show_refresh_cue_target(tree_engine(H.tree), cl, cue);   /* a cue that is current shows it at once */
        tree_mark_dirty(H.tree);
    }
    free(list);
}

/* Whether an object could be added (`id`: what its dmx_show_add_* gave). */
static int added(dmx_id_t id)
{
    if (id == DMX_ID_NONE) { failf("%s", dmx_show_error(SHOW())); return 0; }
    tree_mark_structural(H.tree);
    return 1;
}

/* What an edit of an object did: `structural` ones recompile, `other` ones do not. */
static void mark(int structural, int other)
{
    if (structural) tree_mark_structural(H.tree);
    else if (other) tree_mark_dirty(H.tree);
}

/* Room for slot `i` of a list of the model (arr, n, cap): 1 when it is a new one, blank, -1 when there is none. */
#define SLOT(arr, count, cap, max, i, what) slot_of((void **)&(arr), &(count), &(cap), (max), sizeof *(arr), (int)(i), what)
static int slot_of(void **arr, int *count, int *cap, int max, size_t size, int i, const char *what)
{
    if (i < *count) return 0;
    int rc = show_grow(arr, cap, *count, max, size);
    if (rc) { failf(rc == -1 ? "at most %d %s" : "out of memory", max, what); return -1; }
    ++*count;
    return 1;
}

/* Each kind's record into the model. `o` is the previous record (NULL: write
   every field), `n` the new one. A missing object is added first. */
static void apply_family(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_fam(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_family(Sh, id, "", DMX_BLEND_HTP, 1))) return;
    }
    fam_t *f = &Sh->families[find_fam(Sh, id)];
    /* its blend and react_gm are what a new channel type starts with: the engine reads the channel type's own */
    mark(0, STR(f->name, "name") | ENUM(f->default_blend, "blend", BLENDS) | BOOL(f->react_gm, "reactGm"));
}

static void apply_ct(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    dmx_id_t family = (dmx_id_t)I(n, "family");
    if (find_fam(Sh, family) < 0) return failf("unknown family %u", family);
    if (find_chtype(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_channel_type(Sh, id, family, "", DMX_BLEND_HTP, 1, 0.0f))) return;
    }
    chtype_t *c = &Sh->chtypes[find_chtype(Sh, id)];
    int other = INT(c->family, "family") | STR(c->name, "name");
    mark(ENUM(c->blend, "blend", BLENDS) | BOOL(c->react_gm, "reactGm"), other);
    if (NUM(c->default_value, "defaultValue")) dmx_show_set_channel_type_default(tree_engine(H.tree), id, c->default_value);   /* live */
}

static void apply_ft(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_ft(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_fixture_type(Sh, id, ""))) return;
    }
    ft_t *ft = &Sh->ftypes[find_ft(Sh, id)];
    mark(0, STR(ft->name, "name") | STR(ft->image, "image"));
    yyjson_val *og = F(o, "gobos"), *ng = F(n, "gobos"), *oc = F(o, "channels"), *nc = F(n, "channels");
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(ng, i, cnt, v) {
        int anew = SLOT(ft->gobos, ft->n_gobos, ft->cap_gobos, CAP_FT_GOBO, i, "gobos");
        if (anew < 0) return;
        ft_gobo_t *g = &ft->gobos[i];
        if (anew) snprintf(g->name, sizeof g->name, "Gobo %d", (int)i + 1);
        yyjson_val *o = anew ? NULL : yyjson_arr_get(og, i), *n = v;
        mark(anew, STR(g->name, "name") | STR(g->image, "image"));
    }
    while (ft->n_gobos > (int)yyjson_arr_size(ng) && !dmx_show_ft_del_gobo(Sh, id, ft->n_gobos - 1)) tree_mark_structural(H.tree);
    yyjson_arr_foreach(nc, i, cnt, v) {
        dmx_id_t type = (dmx_id_t)I(v, "channelType");
        if (find_chtype(Sh, type) < 0) return failf("unknown channel type %u", type);
        int anew = SLOT(ft->chans, ft->n_chans, ft->cap_chans, CAP_FT_CH, i, "channels");
        if (anew < 0) return;
        ft_chan_t *c = &ft->chans[i];
        if (anew) c->dmx_channel = 1;
        yyjson_val *o = anew ? NULL : yyjson_arr_get(oc, i), *n = v;
        mark(anew | INT(c->channel_type, "channelType") | INT(c->sub_id, "subId") | INT_IN(c->dmx_channel, "dmxChannel", 1, 512)
             | ENUM(c->res, "res", RESOLUTIONS) | BOOL(c->invert, "invert"), 0);
        if (NUM(c->default_value, "defaultValue")) dmx_show_set_ft_channel_default(tree_engine(H.tree), id, (int)i, c->default_value);   /* live */
        if (g_failed) return;
    }
    while (ft->n_chans > (int)yyjson_arr_size(nc) && !dmx_show_ft_del_channel(Sh, id, ft->n_chans - 1)) tree_mark_structural(H.tree);
}

/* Fixtures may share addresses (the panels warn): the one with the highest id drives them. */
static void apply_fixture(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    dmx_id_t ftid = (dmx_id_t)I(n, "fixtureType");
    if (find_ft(Sh, ftid) < 0) return failf("unknown fixture type %u", ftid);
    if (!in_range(n, "universe", 1, DMX_MAX_UNIVERSES) || !in_range(n, "address", 1, 512)) return;
    if (find_fix(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_fixture(Sh, id, "", ftid, 1, 1))) return;
    }
    fixture_t *f = &Sh->fixtures[find_fix(Sh, id)];
    int other = STR(f->name, "name");
    mark(INT(f->ft_id, "fixtureType") | INT(f->universe, "universe") | INT(f->address, "address"), other);
}

static void apply_group(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_group(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_group(Sh, id, ""))) return;
    }
    group_t *g = &Sh->groups[find_group(Sh, id)];
    mark(0, STR(g->name, "name"));
    yyjson_val *ol = F(o, "lines"), *nl = F(n, "lines"), *v;
    size_t i, cnt;
    yyjson_arr_foreach(nl, i, cnt, v) {
        int anew = SLOT(g->lines, g->n_lines, g->cap_lines, CAP_GROUP_LINES, i, "lines");
        if (anew < 0) return;
        group_line_t *ln = &g->lines[i];
        if (anew) *ln = (group_line_t){ .plus = 1, .target = DMX_SEL_FIXTURE, .every = 1 };
        yyjson_val *o = anew ? NULL : yyjson_arr_get(ol, i), *n = v;
        int edited = BOOL(ln->plus, "plus") | ENUM(ln->target, "target", TARGETS) | INT(ln->from, "from") | BOOL(ln->thru, "thru")
                   | INT(ln->to, "to") | INT_IN(ln->sub_from, "subFrom", 0, 255) | INT_IN(ln->sub_to, "subTo", 0, 255)
                   | INT_IN(ln->every, "every", 0, INT32_MAX);
        if (ln->every < 1) ln->every = 1;
        mark(anew | edited, 0);
        if (g_failed) return;
    }
    while (g->n_lines > (int)yyjson_arr_size(nl) && !dmx_show_group_del_line(Sh, id, g->n_lines - 1)) tree_mark_structural(H.tree);
}

/* The engine only knows that a preset exists: its values name no fixture, and
   a panel writes them into the programmer. */
static void apply_preset(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_preset(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_preset(Sh, id, "", DMX_PRESET_SUBFIXTURE))) return;
    }
    mark(0, STR(Sh->presets[find_preset(Sh, id)].name, "name"));
}

static void apply_cuelist(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_cuelist(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_cuelist(Sh, id, "", DMX_CL_NORMAL, DMX_TRACK_NONE, 1.0f, 1.0f))) return;
    }
    cuelist_t *cl = &Sh->cuelists[find_cuelist(Sh, id)];
    int fade = NUM(cl->fade_sec, "fadeSec"), off_fade = NUM(cl->off_fade_sec, "offFadeSec");
    if (fade) dmx_show_cuelist_set_fade(tree_engine(H.tree), id, cl->fade_sec);              /* from the next go or off */
    if (off_fade) dmx_show_cuelist_set_off_fade(tree_engine(H.tree), id, cl->off_fade_sec);
    mark(0, fade | off_fade | STR(cl->name, "name") | ENUM(cl->mode, "mode", CL_MODES) | ENUM(cl->tracking, "tracking", TRACKS)
            | BOOL(cl->tc_enabled, "tcEnabled") | NUM(cl->tc_offset_sec, "tcOffset"));
}

/* The effects of a cue. A change of the current cue's starts and stops them at once. */
static void apply_cue_effects(dmx_id_t cl, float cue, yyjson_val *list)
{
    dmx_show_t *Sh = SHOW();
    int ci = find_cuelist(Sh, cl), qi = ci < 0 ? -1 : find_cue(&Sh->cuelists[ci], cue);
    if (qi < 0) return;
    cue_t *c = &Sh->cuelists[ci].cues[qi];
    dmx_cue_effect_t was[CAP_EFFECTS];
    int n_was = c->n_fx;
    if (n_was) memcpy(was, c->fx, sizeof *was * (size_t)n_was);
    c->n_fx = 0;
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(list, i, cnt, v)
        if (dmx_show_cue_add_effect(Sh, cl, cue, (dmx_id_t)I(v, "effect"), (float)yyjson_get_num(F(v, "level"))) < 0)
            return failf("%s", dmx_show_error(Sh));
    dmx_show_refresh_cue_effects(tree_engine(H.tree), cl, cue, was, n_was);
}

static void apply_cue(dmx_id_t cl, double cue, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    int ci = find_cuelist(Sh, cl);
    if (ci < 0) return failf("unknown cuelist %u", cl);
    if (find_cue(&Sh->cuelists[ci], (float)cue) < 0) {
        o = NULL;
        if (!added(dmx_show_cuelist_add_cue(Sh, cl, (float)cue, "", 0.5f, 0, 0))) return;
    }
    cue_t *c = &Sh->cuelists[ci].cues[find_cue(&Sh->cuelists[ci], (float)cue)];
    int edited = STR(c->name, "name") | NUM(c->fade_sec, "fadeSec") | NUM(c->delay_sec, "delaySec") | NUM(c->auto_follow_sec, "autoFollowSec")
               | NUM(c->tc_time_sec, "timeSec");
    if (c->tc_time_sec < 0) c->tc_time_sec = 0;
    mark(0, edited);
    int nm = c->n_entries;
    chan_val_t *m = malloc(sizeof *m * (size_t)(nm + 1));
    if (!m) return failf("out of memory");
    if (nm) memcpy(m, c->entries, sizeof *m * (size_t)nm);
    apply_values(cl, (float)cue, F(n, "values"), m, nm);
    free(m);
    if (!g_failed) apply_cue_effects(cl, (float)cue, F(n, "effects"));
}

/* How the colors of an effect go into each other, by name as the manifest has them (dmxe_steps_t). */
static int steps_of(const char *name)
{
    static const char *const NAMES[] = { "even", "share", "smooth", "ring" };
    for (int i = 0; name && i < (int)(sizeof NAMES / sizeof *NAMES); i++) if (!strcmp(name, NAMES[i])) return i;
    return DMXE_COLORS_EVEN;
}

/* "#ff8000" into three bytes: the manifest has checked it. */
static void rgb_of(const char *hex, uint8_t rgb[3])
{
    const unsigned long v = hex[0] == '#' ? strtoul(hex + 1, NULL, 16) : 0;
    for (int c = 0; c < 3; c++) rgb[c] = (uint8_t)(v >> (16 - 8 * c));
}

static effect_area_t area_of(yyjson_val *a)
{
    dmx_id_t group = (dmx_id_t)I(a, "group");
    return (effect_area_t){ group ? DMX_SEL_GROUP : DMX_SEL_FIXTURE, group ? group : (dmx_id_t)I(a, "fixture"),
                            (int)I(a, "columns"), (int)I(a, "rows"), B(a, "reverse") };
}

/* The colors of an effect: a list of its own, or frames of a picture, with the lights that its areas are for. Where these
   are in the picture is not the engine's (the frames come cut already). Only other fixtures or groups take a compile. */
static void apply_colors(dmx_id_t id, yyjson_val *colors)
{
    dmx_show_t *Sh = SHOW();
    effect_t *e = &Sh->effects[find_effect(Sh, id)];
    yyjson_val *areas = F(colors, "areas"), *list = F(colors, "list"), *v;
    const int framed = S(colors, "source")[0] != 0, tones = (int)I(colors, "tones");
    int same = e->n_areas == (int)yyjson_arr_size(areas), n = 0;
    long long cells = 0;
    uint8_t rgb[3 * 256];
    size_t i, cnt;
    yyjson_arr_foreach(list, i, cnt, v) if (n < 256) rgb_of(yyjson_get_str(v), &rgb[3 * n++]);
    yyjson_arr_foreach(areas, i, cnt, v) {
        effect_area_t to = area_of(v);
        if (!to.id) return failf("area %d is of no fixture and no group", (int)i + 1);
        cells += tones ? tones : (long long)(to.columns ? to.columns : 1) * (to.rows ? to.rows : 1);
        same = same && e->areas[i].target == to.target && e->areas[i].id == to.id;
    }
    if (cells > DMX_COLORS_MAX) return failf("%lld cells, an effect shows at most %d", cells, DMX_COLORS_MAX);
    if (dmx_show_effect_set_colors(Sh, id, rgb, n, framed, tones, steps_of(S(colors, "steps")), (float)jnum(colors, "gamma", 1)) < 0) return failf("%s", dmx_show_error(Sh));
    if (!same) e->n_areas = 0;
    yyjson_arr_foreach(areas, i, cnt, v) {
        effect_area_t to = area_of(v);
        if (same) e->areas[i] = to;
        else if (dmx_show_effect_add_area(Sh, id, to.target, to.id, to.columns, to.rows, to.reverse) < 0) return failf("%s", dmx_show_error(Sh));
    }
    if (same) dmx_show_apply_effect(tree_engine(H.tree), id);
    else tree_mark_structural(H.tree);
}

static void apply_effect(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_effect(Sh, id) < 0) {
        o = NULL;
        if (!added(dmx_show_add_effect(Sh, id, "", 1.0f, DMX_ID_NONE, 0.0f))) return;
    }
    effect_t *e = &Sh->effects[find_effect(Sh, id)];
    if (!(N(n, "speedHz") >= 0)) return failf("speed must be >= 0 Hz");
    mark(0, STR(e->name, "name"));
    if (NUM(e->speed_hz, "speedHz") | BOOL(e->tempo, "tempo")) dmx_show_apply_effects(tree_engine(H.tree));   /* live */
    yyjson_val *orows = F(o, "rows"), *nrows = F(n, "rows"), *v;
    size_t i, cnt;
    yyjson_arr_foreach(nrows, i, cnt, v) {
        dmx_id_t type = (dmx_id_t)I(v, "channelType");
        if (F(v, "channelType") && find_chtype(Sh, type) < 0) return failf("unknown channel type %u", type);
        int anew = SLOT(e->rows, e->n_rows, e->cap_rows, CAP_EFF_ROWS, i, "rows");
        if (anew < 0) return;
        dmx_effect_row_t *r = &e->rows[i];
        if (anew) *r = (dmx_effect_row_t){ .curve_id = DMXE_CURVE_SINE, .size = 1.0f, .origin = 0.5f, .rate = 1.0f, .buddying = 1, .wings = 1, .width = 0.5f };
        const dmx_effect_row_t was = *r;
        yyjson_val *o = anew ? NULL : yyjson_arr_get(orows, i), *n = v;
        int edited = INT(r->group_id, "group") | INT(r->channel_type, "channelType") | ENUM(r->curve_id, "curve", CURVES)
                   | NUM(r->origin, "curveOrigin") | NUM(r->rate, "rate") | NUM(r->phase, "phase") | NUM(r->size, "size")
                   | ENUM(r->mode, "mode", EFF_MODES) | ENUM(r->direction, "direction", EFF_DIRS) | INT(r->buddying, "buddying")
                   | INT(r->wings, "wings") | NUM(r->offset, "offset") | NUM(r->swing, "swing") | NUM(r->seed, "seed")
                   | NUM(r->width, "width") | INT(r->repeat, "repeat") | BOOL(r->shuffle, "shuffle") | BOOL(r->whole, "whole")
                   | ENUM(r->color, "color", EFF_COLORS);
        if (g_failed) return;
        if (anew || !dmx_show_row_live(&was, r)) tree_mark_structural(H.tree);
        else if (edited) dmx_show_apply_effect(tree_engine(H.tree), id);
    }
    while (e->n_rows > (int)yyjson_arr_size(nrows) && !dmx_show_effect_del_row(Sh, id, e->n_rows - 1)) tree_mark_structural(H.tree);
    if (!g_failed) apply_colors(id, F(n, "colors"));
}

static void apply_iface(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (!in_range(n, "universe", 1, DMX_MAX_UNIVERSES)) return;
    int anew = find_iface(Sh, id) < 0;
    if (anew) {
        o = NULL;
        if (dmx_show_interface_add(Sh, id, "", "artnet", NULL, 0, 0, 0, 0, 1) == DMX_ID_NONE) return failf("%s", dmx_show_error(Sh));
    }
    iface_t *f = &Sh->interfaces[find_iface(Sh, id)];
    if (changed(o, n, "host") && !artnet_parse_ip(S(n, "host"), 0)) return failf("host: not an IPv4 address");
    if (changed(o, n, "protocol") && NAME("protocol", PROTOCOLS) < 0) return;
    /* where the output goes is not the engine's: no recompile */
    mark(0, anew | STR(f->name, "name") | BOOL(f->enabled, "enabled") | STR(f->protocol, "protocol") | STR(f->host, "host")
            | INT_IN(f->dst_port, "port", 1, 65535) | INT_IN(f->net, "net", 0, 127) | INT_IN(f->subnet, "subnet", 0, 15)
            | INT_IN(f->art_uni, "artUniverse", 0, 15) | INT(f->universe, "universe"));
}

/* ── takes: when each cuelist's current cue changed (for live records) ── */
typedef struct {
    dmx_id_t id;
    double   started_at;     /* hub ms, 0 = never */
    double   fade_end;       /* hub ms */
    int      fading;         /* as last published */
    char     last[256];      /* last published live record */
} take_t;
#define NTAKES 64
static take_t g_takes[NTAKES];

static take_t *take_of(dmx_id_t cl, int create)
{
    for (int i = 0; i < NTAKES; i++) if (g_takes[i].id == cl) return &g_takes[i];
    if (!create) return NULL;
    for (int i = 0; i < NTAKES; i++) if (!g_takes[i].id) { memset(&g_takes[i], 0, sizeof g_takes[i]); g_takes[i].id = cl; return &g_takes[i]; }
    return NULL;
}

static void note_take(dmx_id_t cl, double cue)
{
    take_t *t = take_of(cl, 1);
    if (!t) return;
    dmx_show_t *Sh = SHOW();
    int ci = find_cuelist(Sh, cl);
    double dur = 0;
    if (ci >= 0) {
        cuelist_t *c = &Sh->cuelists[ci];
        int qi = cue > 0 ? find_cue(c, (float)cue) : -1;
        dur = qi >= 0 ? c->cues[qi].delay_sec + c->cues[qi].fade_sec : c->off_fade_sec;
    }
    t->started_at = floor(hub_now_ms());
    t->fade_end = t->started_at + dur * 1000.0;
}

float rec_current(dmx_id_t cl)
{
    entry_t *e = kv_find(P("dmx/cuelist/%u/current", cl));
    return e && e->doc ? (float)yyjson_get_num(yyjson_doc_get_root(e->doc)) : 0.0f;
}

int rec_cue_ids(dmx_id_t cl, float *out)
{
    dmx_show_t *Sh = SHOW();
    int ci = find_cuelist(Sh, cl);
    if (ci < 0) return 0;
    for (int i = 0; i < Sh->cuelists[ci].n_cues; i++) out[i] = Sh->cuelists[ci].cues[i].cue_id;
    return Sh->cuelists[ci].n_cues;
}

static void put_cue_num(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k, double c)
{
    if (c == floor(c)) yyjson_mut_obj_add_sint(d, o, k, (int64_t)c);
    else yyjson_mut_obj_add_real(d, o, k, (double)(float)c == c ? c : c);
}

/* dmx/cuelist/<id>/live: { current, next, previous, fading, startedAt }.
   next/previous are what GO/BACK would take (wrapping); null without cues. */
void rec_publish_live(dmx_id_t cl, int force)
{
    if (find_cuelist(SHOW(), cl) < 0) return;
    take_t *t = take_of(cl, 1);
    if (!t) return;
    static float ids[CAP_CUES_PER_CL];
    int nc = rec_cue_ids(cl, ids);
    double cur = rec_current(cl);
    int idx = -1;
    for (int i = 0; i < nc; i++) if (fabsf(ids[i] - (float)cur) < 0.001f) idx = i;
    double now = hub_now_ms();
    int fading = t->started_at > 0 && now < t->fade_end;
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    put_cue_num(d, o, "current", idx >= 0 ? ids[idx] : 0);
    if (nc) put_cue_num(d, o, "next", ids[idx < 0 ? 0 : (idx + 1) % nc]);
    else yyjson_mut_obj_add_null(d, o, "next");
    if (nc) put_cue_num(d, o, "previous", ids[idx < 0 ? nc - 1 : (idx - 1 + nc) % nc]);
    else yyjson_mut_obj_add_null(d, o, "previous");
    yyjson_mut_obj_add_bool(d, o, "fading", fading);
    if (t->started_at > 0) yyjson_mut_obj_add_real(d, o, "startedAt", t->started_at);
    else yyjson_mut_obj_add_null(d, o, "startedAt");
    char *json = yyjson_mut_write(d, 0, NULL);
    t->fading = fading;
    if (force || strcmp(json, t->last)) {
        snprintf(t->last, sizeof t->last, "%s", json);
        const char *key = P("dmx/cuelist/%u/live", cl);
        uint64_t rev = kv_put_own(key, json);
        entry_t *e = kv_set(key, yyjson_read(json, strlen(json), 0), rev);
        e->output = 1;
    }
    free(json);
    yyjson_mut_doc_free(d);
}

/* ── generic put/delete ─────────────────────────────────────────────── */
static int engine_ready(void)
{
    if (tree_dirty(H.tree)) tree_compile(H.tree);
    return tree_engine(H.tree) != NULL;
}

/* Live values that wait for their object: applied when it is created. */
static void apply_live(const rkey_t *k, yyjson_val *v, int initial);

static void apply_pending(kind_t kind, dmx_id_t id)
{
    const char *keys[2] = { NULL, NULL };
    if (kind == K_CL) { keys[0] = P("dmx/cuelist/%u/level", id); keys[1] = P("dmx/cuelist/%u/current", id); }
    else if (kind == K_EFFECT) keys[0] = P("dmx/effect/%u/level", id);
    for (int i = 0; i < 2 && keys[i]; i++) {
        char key[96];
        snprintf(key, sizeof key, "%s", keys[i]);
        entry_t *e = kv_find(key);
        if (!e || !e->doc) continue;
        rkey_t k = parse_key(key);
        int f = g_failed;
        apply_live(&k, yyjson_doc_get_root(e->doc), 1);
        g_failed = f;
    }
}

static void set_bpm(float bpm)
{
    dmx_show_set_bpm(SHOW(), bpm);
    dmx_show_apply_effects(tree_engine(H.tree));
}

static void set_group_master(dmx_id_t group, float level)
{
    if (tree_set_group_master(H.tree, group, level)) failf("too many group masters");
}

static void apply_live(const rkey_t *k, yyjson_val *v, int initial)
{
    dmx_show_t *Sh = SHOW();
    switch (k->k) {
    case K_GM: tree_set_grand_master(H.tree, (float)yyjson_get_num(v)); break;
    case K_BLACKOUT: tree_set_blackout(H.tree, yyjson_get_bool(v)); break;
    case K_BPM: set_bpm((float)yyjson_get_num(v)); break;
    case K_GROUP_MASTER: set_group_master(k->id, (float)yyjson_get_num(v)); break;
    case K_CL_LEVEL:
        if (find_cuelist(Sh, k->id) < 0) break;               /* applied when the cuelist arrives */
        if (!initial) engine_ready();
        dmx_show_cuelist_level(tree_engine(H.tree), k->id, (float)yyjson_get_num(v));
        break;
    case K_CL_CURRENT: {
        if (find_cuelist(Sh, k->id) < 0) break;
        double cue = yyjson_get_num(v);
        if (!initial) engine_ready();
        if (cue > 0 && find_cue(&Sh->cuelists[find_cuelist(Sh, k->id)], (float)cue) < 0) { failf("unknown cue %s", cue_str(cue)); break; }
        /* no engine yet: the fresh compile re-applies it, see rec_on_compiled */
        if (cue <= 0) dmx_show_cuelist_off(tree_engine(H.tree), k->id);
        else if (initial) dmx_show_cuelist_snap(tree_engine(H.tree), k->id, (float)cue);   /* restore, not act */
        else dmx_show_cuelist_goto(tree_engine(H.tree), k->id, (float)cue);
        if (!initial) note_take(k->id, cue);
        break;
    }
    case K_EFFECT_LEVEL:
        if (find_effect(Sh, k->id) < 0) break;
        if (!initial) engine_ready();
        dmx_show_effect_level(tree_engine(H.tree), k->id, (float)yyjson_get_num(v));
        break;
    case K_PROG:
        if (!initial) engine_ready();
        /* it lives in the show model: a compile applies it too */
        if (dmx_show_programmer_set(Sh, k->id, k->sub, k->ct, (float)yyjson_get_num(v), DMX_ID_NONE)) { failf("%s", dmx_show_error(Sh)); break; }
        dmx_show_apply_programmer(tree_engine(H.tree));
        break;
    case K_TC_SOURCE: tree_tc_source(H.tree, yyjson_get_str(v)); break;
    case K_TC_FPS: tree_tc_fps(H.tree, (float)yyjson_get_num(v)); break;
    case K_TC_RUNNING: if (tree_tc_run(H.tree, yyjson_get_bool(v))) failf("running requires timecode source manual"); break;
    case K_TC_POSITION: tree_tc_seek(H.tree, (float)yyjson_get_num(v)); break;
    default: break;
    }
}

static int object_exists(const rkey_t *k)
{
    dmx_show_t *Sh = SHOW();
    switch (k->k) {
    case K_FAMILY: return find_fam(Sh, k->id) >= 0;
    case K_CT: return find_chtype(Sh, k->id) >= 0;
    case K_FT: return find_ft(Sh, k->id) >= 0;
    case K_FIX: return find_fix(Sh, k->id) >= 0;
    case K_GROUP: return find_group(Sh, k->id) >= 0;
    case K_PRESET: return find_preset(Sh, k->id) >= 0;
    case K_EFFECT: return find_effect(Sh, k->id) >= 0;
    case K_CL: return find_cuelist(Sh, k->id) >= 0;
    case K_IFACE: return find_iface(Sh, k->id) >= 0;
    case K_CUE: {
        int ci = find_cuelist(Sh, k->id);
        return ci >= 0 && find_cue(&Sh->cuelists[ci], (float)k->cue) >= 0;
    }
    default: return 1;
    }
}

/* Deletes the object of a record from the model, if it is there. */
static void delete_object(const rkey_t *k)
{
    dmx_show_t *Sh = SHOW();
    int rc;
    if (!object_exists(k)) return;
    switch (k->k) {
    case K_FAMILY: rc = dmx_show_delete_family(Sh, k->id); break;
    case K_CT: rc = dmx_show_delete_channel_type(Sh, k->id); break;
    case K_FT: rc = dmx_show_delete_fixture_type(Sh, k->id); break;
    case K_FIX: rc = dmx_show_delete_fixture(Sh, k->id); break;
    case K_GROUP: rc = dmx_show_delete_group(Sh, k->id); break;
    case K_PRESET: rc = dmx_show_delete_preset(Sh, k->id); break;
    case K_EFFECT: rc = dmx_show_delete_effect(Sh, k->id); break;
    case K_CL: rc = dmx_show_delete_cuelist(Sh, k->id); break;
    case K_CUE: rc = dmx_show_cue_delete(Sh, k->id, (float)k->cue); break;
    case K_IFACE: rc = dmx_show_delete_interface(Sh, k->id); break;
    default: return;
    }
    if (rc) return failf("%s", dmx_show_error(Sh));
    mark(k->k != K_IFACE, 1);
}

/* Apply one value (o = previous normalized value or NULL). */
static void apply(const rkey_t *k, yyjson_val *o, yyjson_val *n, int initial)
{
    int existed = object_exists(k);
    switch (k->k) {
    case K_FAMILY: apply_family(k->id, o, n); break;
    case K_CT: apply_ct(k->id, o, n); break;
    case K_FT: apply_ft(k->id, o, n); break;
    case K_FIX: apply_fixture(k->id, o, n); break;
    case K_GROUP: apply_group(k->id, o, n); break;
    case K_PRESET: apply_preset(k->id, o, n); break;
    case K_EFFECT: apply_effect(k->id, o, n); break;
    case K_CL: apply_cuelist(k->id, o, n); break;
    case K_CUE: apply_cue(k->id, k->cue, o, n); break;
    case K_IFACE: apply_iface(k->id, o, n); break;
    default: apply_live(k, n, initial); return;
    }
    if (!g_failed && !existed && (k->k == K_CL || k->k == K_EFFECT)) apply_pending(k->k, k->id);
    if (!g_failed && k->k == K_CL) rec_publish_live(k->id, 0);
    if (!g_failed && k->k == K_CUE) rec_publish_live(k->id, 0);
}

/* Remove what a deleted key held. Cascades remove the object's live keys
   (and a cuelist's cues) from KV too. */
static void remove_key_cascade(const char *key)
{
    entry_t *e = kv_find(key);
    if (!e) return;
    kv_delete_own(key);
    kv_forget(key);
    holds_hand(key);
}

static void unapply(const rkey_t *k, const char *key)
{
    (void)key;
    /* what is current goes off first, and its effects with it */
    if (k->k == K_CL) dmx_show_cuelist_off(tree_engine(H.tree), k->id);
    if (k->k == K_CUE) {
        char cur[96], err[160];
        snprintf(cur, sizeof cur, "dmx/cuelist/%u/current", k->id);
        entry_t *e = kv_find(cur);
        if (e && e->doc && (float)yyjson_get_num(yyjson_doc_get_root(e->doc)) == (float)k->cue && rec_write(cur, "0", err, sizeof err) < 0) LOG("%s", err);
    }
    delete_object(k);
    char **keys;
    int n = 0;
    switch (k->k) {
    case K_GROUP: remove_key_cascade(P("dmx/group/%u/master", k->id)); set_group_master(k->id, 1); break;
    case K_EFFECT:
        remove_key_cascade(P("dmx/effect/%u/level", k->id));
        remove_key_cascade(P("dmx/effect/%u/live", k->id));
        break;
    case K_FIX:
        n = kv_keys(P("dmx/programmer/%u/", k->id), &keys);
        for (int i = 0; i < n; i++) remove_key_cascade(keys[i]);
        kv_free_keys(keys, n);
        break;
    case K_CL: {
        remove_key_cascade(P("dmx/cuelist/%u/level", k->id));
        remove_key_cascade(P("dmx/cuelist/%u/current", k->id));
        remove_key_cascade(P("dmx/cuelist/%u/live", k->id));
        n = kv_keys(P("dmx/cue/%u/", k->id), &keys);
        for (int i = 0; i < n; i++) remove_key_cascade(keys[i]);
        kv_free_keys(keys, n);
        take_t *t = take_of(k->id, 0);
        if (t) t->id = 0;
        break;
    }
    case K_CUE: rec_publish_live(k->id, 0); break;
    /* live keys go back to their defaults */
    case K_GM: tree_set_grand_master(H.tree, 1); break;
    case K_BLACKOUT: tree_set_blackout(H.tree, 0); break;
    case K_BPM: set_bpm(120); break;
    case K_GROUP_MASTER: set_group_master(k->id, 1); break;
    case K_CL_LEVEL: dmx_show_cuelist_level(tree_engine(H.tree), k->id, 1); break;
    case K_CL_CURRENT:
        if (find_cuelist(SHOW(), k->id) >= 0) {
            dmx_show_cuelist_off(tree_engine(H.tree), k->id);
            note_take(k->id, 0);
        }
        break;
    case K_EFFECT_LEVEL: dmx_show_effect_level(tree_engine(H.tree), k->id, 0); break;
    case K_PROG: dmx_show_programmer_release(SHOW(), k->id, k->sub, k->ct); dmx_show_apply_programmer(tree_engine(H.tree)); break;
    case K_TC_SOURCE: tree_tc_source(H.tree, "off"); break;
    case K_TC_FPS: tree_tc_fps(H.tree, 30); break;
    case K_TC_RUNNING: tree_tc_run(H.tree, 0); break;
    default: break;
    }
}

/* Validate a raw value for `key`: the normalized doc, or NULL + reason. */
static yyjson_doc *validate(const char *key, const rkey_t *k, const prop_t *p, const char *raw,
                            int *coerced, char *why, size_t cap)
{
    *coerced = 0;
    if (k->k == K_BAD) { snprintf(why, cap, "%s: not a valid key (ids are positive integers)", key); return NULL; }
    yyjson_doc *in = yyjson_read(raw, strlen(raw), 0);
    if (!in) { snprintf(why, cap, "%s: not JSON", key); return NULL; }
    char e[200];
    yyjson_doc *out = schema_check(yyjson_doc_get_root(in), p->schema, 1, coerced, e, sizeof e);
    yyjson_doc_free(in);
    if (!out) snprintf(why, cap, "%s: invalid value (%s)", key, e);
    return out;
}

static void begin(void) { g_failed = 0; g_err[0] = 0; }

/* Undo a refused write: re-apply the previous value fully, or remove the
   object the write created. */
static void rollback(const rkey_t *k, const char *key, yyjson_val *prev, yyjson_val *bad)
{
    begin();
    if (prev) apply(k, NULL, prev, 0);
    else if (k->k <= K_IFACE) delete_object(k);
    else unapply(k, key);
    (void)bad;
    if (g_failed) LOG("rollback of %s: %s", key, g_err);
    g_failed = 0;
}

int rec_put(const char *key, const char *raw, uint64_t rev)
{
    kv_note_rev(rev);
    entry_t *e = kv_find(key);
    if (e && rev && rev <= e->rev) return 0;                 /* stale or repeated */
    if (!strncmp(key, "held/", 5)) {                         /* holds_restore reads it */
        kv_set(key, yyjson_read(raw, strlen(raw), 0), rev);
        return 0;
    }
    prop_t p = schema_prop(key);
    if (!p.schema) return 0;                                 /* not ours to apply */
    rkey_t k = parse_key(key);
    if (p.read_only || rec_is_output(k.k)) {
        /* our own output from a previous run */
        entry_t *o = kv_set(key, yyjson_read(raw, strlen(raw), 0), rev);
        o->output = 1;
        return 0;
    }
    char why[320];
    int coerced = 0;
    yyjson_doc *norm = validate(key, &k, &p, raw, &coerced, why, sizeof why);
    if (!norm) {
        /* stored by an older version, or by hand: reported and removed */
        ERR_EVENT("invalid", key, "%s", why);
        kv_delete_own(key);
        return -1;
    }
    yyjson_val *prev = e && e->doc ? yyjson_doc_get_root(e->doc) : NULL;
    begin();
    apply(&k, prev, yyjson_doc_get_root(norm), 1);
    if (g_failed) {
        char msg[320];
        snprintf(msg, sizeof msg, "%s: %s", key, g_err);
        rollback(&k, key, prev, yyjson_doc_get_root(norm));
        ERR_EVENT("invalid", key, "%s", msg);
        yyjson_doc_free(norm);
        return -1;
    }
    if (coerced) {
        /* a corrected scalar: written back (the SDK's coerce) */
        char *fixed = yyjson_write(norm, 0, NULL);
        uint64_t r2 = kv_put_own(key, fixed);
        kv_set(key, norm, r2);
        free(fixed);
    } else {
        kv_set(key, norm, rev);
    }
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    return 0;
}

/* Validate, apply and write (check: only validate); `*written` (when asked)
   is the text put, the value as applied (malloc'd). */
static int write_impl(const char *key, const char *json, int check, char **written, char *err, size_t errcap)
{
    prop_t p = schema_prop(key);
    rkey_t k = parse_key(key);
    if (!p.schema || p.read_only) { snprintf(err, errcap, "%s: not a writable key", key); return -1; }
    int coerced = 0;
    yyjson_doc *norm = validate(key, &k, &p, json, &coerced, err, errcap);
    if (!norm) return -1;
    entry_t *e = kv_find(key);
    yyjson_val *prev = e && e->doc ? yyjson_doc_get_root(e->doc) : NULL;
    if (check) {
        if (k.k == K_CL_CURRENT) {   /* a take that would light nothing */
            dmx_show_t *S = SHOW();
            int ci = find_cuelist(S, k.id);
            double cue = yyjson_get_num(yyjson_doc_get_root(norm));
            if (ci < 0) snprintf(err, errcap, "%s: unknown cuelist %u", key, k.id);
            else if (cue > 0 && find_cue(&S->cuelists[ci], (float)cue) < 0) snprintf(err, errcap, "%s: unknown cue %s", key, cue_str(cue));
            else ci = -2;
            if (ci != -2) { yyjson_doc_free(norm); return -1; }
        }
        *written = coerced ? yyjson_write(norm, 0, NULL) : strdup(json);
        yyjson_doc_free(norm);
        return 0;
    }
    begin();
    apply(&k, prev, yyjson_doc_get_root(norm), 0);
    if (g_failed) {
        snprintf(err, errcap, "%s: %s", key, g_err);
        rollback(&k, key, prev, NULL);
        yyjson_doc_free(norm);
        return -1;
    }
    char *text = coerced ? yyjson_write(norm, 0, NULL) : strdup(json);
    uint64_t rev = kv_put_own(key, text);
    kv_set(key, norm, rev);
    if (written) *written = text;
    else free(text);
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    holds_hand(key);
    return 0;
}

int rec_hold(const char *key, const char *json, int moving, int put, char *err, size_t errcap)
{
    rkey_t k = parse_key(key);
    yyjson_doc *doc = yyjson_read(json, strlen(json), 0);
    if (!doc) { snprintf(err, errcap, "%s: not JSON", key); return -1; }
    begin();
    apply_live(&k, yyjson_doc_get_root(doc), moving && k.k != K_CL_CURRENT);
    if (g_failed) {
        snprintf(err, errcap, "%s: %s", key, g_err);
        yyjson_doc_free(doc);
        return -1;
    }
    if (!put) { yyjson_doc_free(doc); return 0; }
    kv_set(key, doc, kv_put_own(key, json));
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    return 0;
}

int rec_write(const char *key, const char *json, char *err, size_t errcap)
{
    return write_impl(key, json, 0, NULL, err, errcap);
}

uint64_t rec_remove(const char *key)
{
    entry_t *e = kv_find(key);
    if (!e) return 0;
    rkey_t k = parse_key(key);
    uint64_t rev = kv_delete_own(key);
    kv_forget(key);
    begin();
    unapply(&k, key);
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    holds_hand(key);
    return rev;
}

const char *rec_program(yyjson_val *values, int *count, char *err, size_t errcap)
{
    *count = 0;
    if (!yyjson_is_obj(values)) { snprintf(err, errcap, "dmx/@program: values is an object { \"<fixture>/<sub>/<channelType>\": 0..1 or null }"); return "invalid"; }
    size_t n = yyjson_obj_size(values), i, cnt;
    typedef struct { rkey_t k; yyjson_doc *doc; } item_t;   /* doc NULL: released */
    item_t *items = calloc(n + 1, sizeof *items);
    if (!items) { snprintf(err, errcap, "out of memory"); return "failed"; }
    dmx_show_t *Sh = SHOW();
    const char *code = NULL;
    int more = 0;
    yyjson_val *name, *v;
    yyjson_obj_foreach(values, i, cnt, name, v) {           /* first all of them, then nothing can fail */
        const char *key = P("dmx/programmer/%.80s", yyjson_get_str(name));
        items[i].k = parse_key(key);
        char why[200] = "ids are positive integers";
        int coerced;
        if (items[i].k.k == K_PROG && yyjson_is_null(v)) continue;
        if (items[i].k.k == K_PROG) items[i].doc = schema_check(v, schema_prop(key).schema, 1, &coerced, why, sizeof why);
        if (!items[i].doc) { snprintf(err, errcap, "%s: %s", key, why); code = "invalid"; break; }
        more += !dmx_show_programmer_has(Sh, items[i].k.id, items[i].k.sub, items[i].k.ct);
    }
    if (!code && dmx_show_programmer_reserve(Sh, more) < 0) {
        int full = Sh->n_prog + more > CAP_PROG;
        if (full) snprintf(err, errcap, "the programmer holds at most %d values", CAP_PROG);
        else snprintf(err, errcap, "out of memory");
        code = full ? "too-large" : "failed";
    }
    if (!code) engine_ready();
    for (i = 0; i < n; i++) {
        const rkey_t *k = &items[i].k;
        if (code) { if (items[i].doc) yyjson_doc_free(items[i].doc); continue; }
        const char *key = P("dmx/programmer/%u/%d/%u", k->id, k->sub, k->ct);
        if (items[i].doc) {
            dmx_show_programmer_set(Sh, k->id, k->sub, k->ct, (float)yyjson_get_num(yyjson_doc_get_root(items[i].doc)), DMX_ID_NONE);
            char *text = yyjson_write(items[i].doc, 0, NULL);
            kv_set(key, items[i].doc, kv_put_own(key, text));
            free(text);
        } else {
            dmx_show_programmer_release(Sh, k->id, k->sub, k->ct);
            remove_key_cascade(key);
        }
        (*count)++;
    }
    if (!code) dmx_show_apply_programmer(tree_engine(H.tree));   /* once, for all of them */
    free(items);
    return code;
}

void rec_program_clear(void)
{
    dmx_show_programmer_clear(SHOW());
    dmx_show_apply_programmer(tree_engine(H.tree));
    char **keys;
    int n = kv_keys("dmx/programmer/", &keys);
    for (int i = 0; i < n; i++) remove_key_cascade(keys[i]);
    kv_free_keys(keys, n);
}

const char *rec_set(const char *key, const char *json, int merge, int create, int check,
                    char **out, uint64_t *rev, char *err, size_t errcap)
{
    *out = NULL;
    *rev = 0;
    prop_t p = schema_prop(key);
    rkey_t k = parse_key(key);
    if (!p.schema) { snprintf(err, errcap, "%s is not a key of dmx", key); return "invalid"; }
    if (p.read_only || rec_is_output(k.k)) {
        snprintf(err, errcap, "%s is read-only", key);
        return "read-only";
    }
    entry_t *e = kv_find(key);
    if (!json) {
        if (!check) *rev = rec_remove(key);
        *out = strdup("null");
        return NULL;
    }
    if (create && e && e->doc && !yyjson_is_null(yyjson_doc_get_root(e->doc))) {
        snprintf(err, errcap, "%s exists", key);
        return "exists";
    }
    char *merged = NULL;
    if (merge) {
        yyjson_doc *patch = yyjson_read(json, strlen(json), 0);
        if (!patch || !yyjson_is_obj(yyjson_doc_get_root(patch))) {
            if (patch) yyjson_doc_free(patch);
            snprintf(err, errcap, "%s: a merge is an object", key);
            return "invalid";
        }
        yyjson_mut_doc *md = yyjson_mut_doc_new(NULL);
        yyjson_mut_val *m = yyjson_merge_patch(md, e && e->doc ? yyjson_doc_get_root(e->doc) : NULL, yyjson_doc_get_root(patch));
        if (m) {
            yyjson_mut_doc_set_root(md, m);
            merged = yyjson_mut_write(md, 0, NULL);
        }
        yyjson_mut_doc_free(md);
        yyjson_doc_free(patch);
        if (!merged) { snprintf(err, errcap, "%s: the merge failed", key); return "failed"; }
        json = merged;
    }
    int bad = write_impl(key, json, check, out, err, errcap) < 0;
    e = kv_find(key);
    if (!bad && !check) *rev = e ? e->rev : 0;
    free(merged);
    return bad ? "invalid" : NULL;
}

/* ── engine callbacks ───────────────────────────────────────────────── */
/* The engine moved a cuelist (auto-follow, timecode): publish `current`
   as any client would, without applying it again. */
void rec_on_current(void *opaque, dmx_id_t cl, float cue)
{
    (void)opaque;
    const char *key = P("dmx/cuelist/%u/current", cl);
    char k2[96], json[32];
    snprintf(k2, sizeof k2, "%s", key);
    snprintf(json, sizeof json, "%s", cue_str(cue));
    uint64_t rev = kv_put_own(k2, json);
    kv_set(k2, yyjson_read(json, strlen(json), 0), rev);
    note_take(cl, cue);
    rec_publish_live(cl, 0);
    holds_hand(k2);
}

static void reapply_live(entry_t *e, void *arg)
{
    (void)arg;
    if (e->output || !e->doc) return;
    rkey_t k = parse_key(e->key);
    if (k.k != K_CL_LEVEL && k.k != K_EFFECT_LEVEL && k.k != K_CL_CURRENT) return;
    int f = g_failed;
    char err[sizeof g_err];
    memcpy(err, g_err, sizeof err);
    g_failed = 0;
    apply_live(&k, yyjson_doc_get_root(e->doc), 1);   /* `current` snaps */
    g_failed = f;
    memcpy(g_err, err, sizeof err);
}

/* A fresh engine (there was none to carry the runtime over): the live
   values of the KV are its runtime. */
void rec_on_compiled(void *opaque, int fresh)
{
    (void)opaque;
    if (!fresh) return;
    kv_each("dmx/", reapply_live, NULL);
}

/* ── per-frame outputs ──────────────────────────────────────────────── */
static char g_status_last[512];
static int64_t g_tc_frame = -1;
static int g_tc_running = -1;
static char g_tc_source[8];

static void put_output(const char *key, const char *json)
{
    uint64_t rev = kv_put_own(key, json);
    entry_t *e = kv_set(key, yyjson_read(json, strlen(json), 0), rev);
    e->output = 1;
}

/* Where the running effects are, for the engines in the browsers: `cycles` run
   at hub time `at`, at `speedHz` cycles per second. Written when an effect
   starts, stops or changes its speed (while that goes on, once a second: the
   browsers have the speed itself), and when it is not where the last record
   puts it (a new engine, a hub clock that was set), and when its areas are cut
   into other cells (a fixture that came into a group). */
static void effects_frame(double now)
{
    /* what a cue has set, as any client would (without applying it again) */
    dmx_id_t id;
    float level;
    for (int i = 0, taken; (taken = dmx_show_effect_taken(tree_engine(H.tree), i, &id, &level)) >= 0; i++) {
        char key[96], json[32];
        snprintf(key, sizeof key, "dmx/effect/%u/level", id);
        entry_t *e = kv_find(key);
        if (!taken || (e && e->doc && (float)yyjson_get_num(yyjson_doc_get_root(e->doc)) == level)) continue;
        snprintf(json, sizeof json, "%.6g", (double)level);
        uint64_t rev = kv_put_own(key, json);
        kv_set(key, yyjson_read(json, strlen(json), 0), rev);
        holds_hand(key);
    }

    static struct { dmx_effect_run_t run; double at; } last[CAP_EFFECTS];
    static int n_last;
    dmx_effect_run_t r;
    int n = 0;
    for (; n < CAP_EFFECTS && dmx_show_effect_run(tree_engine(H.tree), n, &r) == 0; n++) {
        int running = r.running;
        if (n < n_last && last[n].run.id == r.id) {
            const dmx_effect_run_t *l = &last[n].run;
            double off = l->cycles + (now - last[n].at) / 1000 * l->speed - r.cycles;
            if (running == l->running && r.cut == l->cut
                && (!running || (l->speed == r.speed ? fabs(off) < 0.02 : now - last[n].at < 1000))) continue;
        } else if (!running && !kv_find(P("dmx/effect/%u/live", r.id))) {
            last[n].run = r;            /* never ran: nothing to say */
            continue;
        }
        last[n].run = r;
        last[n].at = now;
        /* the sampler cuts the picture as the engine does: it is told the cells of the areas that leave them to it */
        static char json[192 + 6 * CAP_EFF_AREAS];
        int len = snprintf(json, sizeof json, "{\"running\":%s,\"cycles\":%.4f,\"at\":%.1f,\"speedHz\":%.5f",
                           running ? "true" : "false", r.cycles, now, (double)r.speed);
        for (int k = 0, c; r.cut && (c = dmx_show_effect_cells(tree_engine(H.tree), r.id, k)) >= 0; k++)
            len += snprintf(json + len, sizeof json - (size_t)len, "%s%d", k ? "," : ",\"cells\":[", c);
        snprintf(json + len, sizeof json - (size_t)len, r.cut ? "]}" : "}");
        put_output(P("dmx/effect/%u/live", r.id), json);
    }
    n_last = n;
}

void rec_frame(void)
{
    /* cuelist live records: a fade that ended flips `fading` */
    double now = hub_now_ms();
    for (int i = 0; i < NTAKES; i++) {
        take_t *t = &g_takes[i];
        if (!t->id) continue;
        int fading = t->started_at > 0 && now < t->fade_end;
        if (fading != t->fading) rec_publish_live(t->id, 0);
    }
    effects_frame(now);

    /* timecode: once per displayed frame while running, and on every
       start/stop/source change */
    tree_tc_t tc;
    tree_timecode(H.tree, &tc);
    if ((tc.running && tc.frame != g_tc_frame) || tc.running != g_tc_running || strcmp(tc.source, g_tc_source)) {
        g_tc_frame = tc.frame;
        g_tc_running = tc.running;
        snprintf(g_tc_source, sizeof g_tc_source, "%s", tc.source);
        char json[256];
        snprintf(json, sizeof json,
                 "{\"source\":\"%s\",\"time\":%.3f,\"h\":%d,\"m\":%d,\"s\":%d,\"f\":%d,\"fps\":%d,\"running\":%s}",
                 tc.source, tc.time, tc.h, tc.m, tc.s, tc.f, tc.fps, tc.running ? "true" : "false");
        put_output("dmx/timecode/live", json);
    }

    /* status */
    dmx_show_t *Sh = SHOW();
    dmx_show_engine_t *se = tree_engine(H.tree);
    int dirty = tree_dirty(H.tree);
    int compiled = se && !dirty;
    int unis[2 * DMX_MAX_UNIVERSES + 1] = {0};   /* a fixture may spill into the universe after the last */
    uint8_t frame[512];
    for (int u = 1; se && u <= 2 * DMX_MAX_UNIVERSES; u++) unis[u] = dmx_show_wire_u8(se, u, frame) == 0;
    int outputs = 0;
    for (int i = 0; i < Sh->n_ifaces; i++) {
        iface_t *f = &Sh->interfaces[i];
        if (!f->enabled || !unis[f->universe]) continue;
        int art = H.artnet_on && (!strcmp(f->protocol, "artnet") || !strcmp(f->protocol, "both"));
        int sacn = H.sacn_on && (!strcmp(f->protocol, "sacn") || !strcmp(f->protocol, "both"));
        if (art || sacn) outputs++;
    }
    const char *err = (!se && !dirty && Sh->n_fixtures > 0) ? dmx_show_error(Sh) : NULL;
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_bool(d, o, "compiled", compiled);
    if (err) yyjson_mut_obj_add_strcpy(d, o, "error", err);
    else yyjson_mut_obj_add_null(d, o, "error");
    yyjson_mut_obj_add_int(d, o, "revision", tree_revision(H.tree));
    yyjson_mut_obj_add_real(d, o, "tickHz", H.tick_hz);
    yyjson_mut_val *ua = yyjson_mut_arr(d);
    for (int u = 1; u <= 2 * DMX_MAX_UNIVERSES; u++) if (unis[u]) yyjson_mut_arr_add_int(d, ua, u);
    yyjson_mut_obj_add_val(d, o, "universes", ua);
    yyjson_mut_obj_add_int(d, o, "outputs", outputs);
    char *json = yyjson_mut_write(d, 0, NULL);
    if (strcmp(json, g_status_last)) {
        snprintf(g_status_last, sizeof g_status_last, "%s", json);
        put_output("dmx/status", json);
    }
    free(json);
    yyjson_mut_doc_free(d);
}
