/* records.c — KV keys ↔ tree paths (see host.h, ext/dmx/README.md).
 *
 * One record per show object (dmx/fixture/5 → /fixture/5/…), diffed
 * against the previous record so only changed fields reach the tree (a
 * renamed fixture does not recompile) and removed list items are deleted.
 * Live keys apply at once. A record the tree refuses is rolled back (the
 * previous record re-applied, or the new object deleted), reported as
 * event/dmx/error and put back in KV with compare-and-set. */
#include "host.h"

#include <math.h>
#include <stdarg.h>

/* ── keys ───────────────────────────────────────────────────────────── */
typedef enum {
    K_NONE, K_BAD,
    K_FAMILY, K_CT, K_FT, K_FIX, K_GROUP, K_PRESET, K_SM, K_EFFECT, K_CL, K_CUE, K_UNI, K_IFACE,
    K_GROUP_MASTER, K_CL_LEVEL, K_CL_CURRENT, K_EFFECT_SIZE, K_SM_BPM, K_PROG,
    K_GM, K_BLACKOUT, K_TC_SOURCE, K_TC_FPS, K_TC_RUNNING, K_TC_POSITION,
    K_CL_LIVE, K_TC_LIVE, K_STATUS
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
          : IS(1, "speed-master") ? K_SM : IS(1, "effect") ? K_EFFECT : IS(1, "cuelist") ? K_CL
          : IS(1, "universe") ? K_UNI : IS(1, "interface") ? K_IFACE : K_NONE;
    } else {
        k = IS(1, "group") && IS(3, "master") ? K_GROUP_MASTER
          : IS(1, "cuelist") && IS(3, "level") ? K_CL_LEVEL
          : IS(1, "cuelist") && IS(3, "current") ? K_CL_CURRENT
          : IS(1, "cuelist") && IS(3, "live") ? K_CL_LIVE
          : IS(1, "effect") && IS(3, "size") ? K_EFFECT_SIZE
          : IS(1, "speed-master") && IS(3, "bpm") ? K_SM_BPM : K_NONE;
    }
#undef IS
    if (k == K_NONE) return r;
    r.k = id ? k : K_BAD;
    if (k == K_UNI && id > DMX_MAX_UNIVERSES) r.k = K_BAD;
    return r;
}

int rec_rank(const char *key)
{
    switch (parse_key(key).k) {
    case K_FAMILY: return 1;
    case K_CT: return 2;
    case K_FT: return 3;
    case K_FIX: return 4;
    case K_GROUP: return 5;
    case K_PRESET: return 6;
    case K_SM: return 7;
    case K_EFFECT: return 8;
    case K_CL: return 9;
    case K_CUE: return 10;
    case K_UNI: return 11;
    case K_IFACE: return 12;
    case K_TC_SOURCE: return 19;
    case K_CL_CURRENT: return 30;
    case K_CL_LIVE: case K_TC_LIVE: case K_STATUS: return 40;
    default: return 20;
    }
}

/* ── tree application ───────────────────────────────────────────────── */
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

static void ap(const char *path, tree_val_t v)
{
    if (g_failed) return;
    char e[200];
    if (tree_apply(H.tree, path, &v, e, sizeof e) < 0) {
        g_failed = 1;
        snprintf(g_err, sizeof g_err, "%s", e);
    }
}

static void del(const char *path)
{
    if (g_failed) return;
    char e[200];
    if (tree_delete(H.tree, path, e, sizeof e) < 0) {
        g_failed = 1;
        snprintf(g_err, sizeof g_err, "%s", e);
    }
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

#define AP_STR(path, k)  do { if (changed(o, n, k)) ap(path, tree_str(S(n, k))); } while (0)
#define AP_NUM(path, k)  do { if (changed(o, n, k)) ap(path, tree_num(N(n, k))); } while (0)
#define AP_INT(path, k)  do { if (changed(o, n, k)) ap(path, tree_int(I(n, k))); } while (0)
#define AP_BOOL(path, k) do { if (changed(o, n, k)) ap(path, tree_bool(B(n, k))); } while (0)

static dmx_show_t *SHOW(void) { return tree_show(H.tree); }

/* The fmt for a cue id in a path or a key ("2", "1.5"). */
static const char *cue_str(double c)
{
    static char buf[4][32];
    static int at;
    char *b = buf[at++ % 4];
    if (c == floor(c)) snprintf(b, 32, "%lld", (long long)c);
    else snprintf(b, 32, "%.6g", c);
    return b;
}

/* A list of value triples (preset values, cue values): set what is new or
   changed, delete what the model has and the record no longer lists. */
typedef struct { dmx_id_t f; int s; dmx_id_t ct; } triple_t;

static yyjson_val *find_triple(yyjson_val *arr, dmx_id_t f, int s, dmx_id_t ct)
{
    size_t i, cnt;
    yyjson_val *v, *found = NULL;
    if (!arr) return NULL;
    yyjson_arr_foreach(arr, i, cnt, v) {
        if ((dmx_id_t)I(v, "fixtureId") == f && (int)I(v, "subId") == s && (dmx_id_t)I(v, "channelType") == ct)
            found = v;   /* last one wins, like the model */
    }
    return found;
}

static void apply_values(const char *base, yyjson_val *ov, yyjson_val *nv,
                         const triple_t *model, int n_model)
{
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(nv, i, cnt, v) {
        dmx_id_t f = (dmx_id_t)I(v, "fixtureId"), ct = (dmx_id_t)I(v, "channelType");
        int s = (int)I(v, "subId");
        yyjson_val *old = find_triple(ov, f, s, ct);
        int in_model = 0;
        for (int k = 0; k < n_model; k++)
            if (model[k].f == f && model[k].s == s && model[k].ct == ct) in_model = 1;
        if (!old || !in_model || changed(old, v, "value"))
            ap(P("%s/values/%u/%d/%u", base, f, s, ct), tree_num(N(v, "value")));
    }
    for (int k = 0; k < n_model; k++)
        if (!find_triple(nv, model[k].f, model[k].s, model[k].ct))
            del(P("%s/values/%u/%d/%u", base, model[k].f, model[k].s, model[k].ct));
}

/* Each kind's record → leaves. `o` is the previous record (NULL: write
   every field), `n` the new one. */
static void apply_family(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    AP_STR(P("/family/%u/name", id), "name");
    AP_STR(P("/family/%u/blend", id), "blend");
    AP_BOOL(P("/family/%u/react_gm", id), "reactGm");
}

static void apply_ct(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    if (find_chtype(SHOW(), id) < 0) o = NULL;
    AP_INT(P("/channel_type/%u/family", id), "family");   /* first: creates it */
    AP_STR(P("/channel_type/%u/name", id), "name");
    AP_STR(P("/channel_type/%u/blend", id), "blend");
    AP_BOOL(P("/channel_type/%u/react_gm", id), "reactGm");
    AP_NUM(P("/channel_type/%u/default_value", id), "defaultValue");
}

static void apply_ft(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_ft(Sh, id) < 0) o = NULL;
    ap(P("/fixture_type/%u/name", id), tree_str(S(n, "name")));   /* creates it; names are cheap */
    AP_STR(P("/fixture_type/%u/image", id), "image");
    int fi = find_ft(Sh, id);
    if (fi < 0) return;
    yyjson_val *og = F(o, "gobos"), *ng = F(n, "gobos");
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(ng, i, cnt, v) {
        yyjson_val *ov = (og && (int)i < Sh->ftypes[fi].n_gobos) ? yyjson_arr_get(og, i) : NULL;
        yyjson_val *oo = o, *nn = n;
        o = ov; n = v;
        AP_STR(P("/fixture_type/%u/gobos/%zu/name", id, i), "name");
        AP_STR(P("/fixture_type/%u/gobos/%zu/image", id, i), "image");
        o = oo; n = nn;
    }
    for (int k = Sh->ftypes[fi].n_gobos - 1; k >= (int)yyjson_arr_size(ng) && !g_failed; k--)
        del(P("/fixture_type/%u/gobos/%d", id, k));
    yyjson_val *oc = F(o, "channels"), *nc = F(n, "channels");
    yyjson_arr_foreach(nc, i, cnt, v) {
        yyjson_val *ov = (oc && (int)i < Sh->ftypes[fi].n_chans) ? yyjson_arr_get(oc, i) : NULL;
        if ((int)i >= Sh->ftypes[fi].n_chans) ov = NULL;
        yyjson_val *oo = o, *nn = n;
        o = ov; n = v;
        AP_INT(P("/fixture_type/%u/channels/%zu/channel_type", id, i), "channelType");
        AP_INT(P("/fixture_type/%u/channels/%zu/sub", id, i), "subId");
        AP_INT(P("/fixture_type/%u/channels/%zu/dmx_channel", id, i), "dmxChannel");
        AP_STR(P("/fixture_type/%u/channels/%zu/resolution", id, i), "res");
        AP_BOOL(P("/fixture_type/%u/channels/%zu/invert", id, i), "invert");
        AP_NUM(P("/fixture_type/%u/channels/%zu/default_value", id, i), "defaultValue");
        o = oo; n = nn;
    }
    for (int k = Sh->ftypes[fi].n_chans - 1; k >= (int)yyjson_arr_size(nc) && !g_failed; k--)
        del(P("/fixture_type/%u/channels/%d", id, k));
}

/* DMX slots a fixture type occupies from its start address. */
static int footprint(const dmx_show_t *Sh, int fti)
{
    int w = 0;
    if (fti < 0) return 0;
    const ft_t *ft = &Sh->ftypes[fti];
    for (int i = 0; i < ft->n_chans; i++) {
        int end = ft->chans[i].dmx_channel + (ft->chans[i].res == DMX_RES_16BIT ? 1 : 0);
        if (end > w) w = end;
    }
    return w;
}

static void apply_fixture(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_fix(Sh, id) < 0) o = NULL;
    dmx_id_t ftid = (dmx_id_t)I(n, "fixtureType");
    int uni = (int)I(n, "universe"), addr = (int)I(n, "address");
    int fti = find_ft(Sh, ftid);
    if (fti < 0) return failf("unknown fixture type %u", ftid);
    if (uni < 1 || uni > DMX_MAX_UNIVERSES) return failf("universe %d is out of range (1..%d)", uni, DMX_MAX_UNIVERSES);
    int w = footprint(Sh, fti);
    long a0 = (long)(uni - 1) * 512 + addr - 1, a1 = a0 + w;
    for (int i = 0; i < Sh->n_fixtures && w > 0; i++) {
        const fixture_t *f = &Sh->fixtures[i];
        if (f->id == id) continue;
        int fw = footprint(Sh, find_ft(Sh, f->ft_id));
        long b0 = (long)(f->universe - 1) * 512 + f->address - 1, b1 = b0 + fw;
        if (fw > 0 && a0 < b1 && b0 < a1)
            return failf("fixture %u (universe %d, address %d..%ld) overlaps fixture %u (address %d..%ld)", id, uni,
                         addr, (long)addr + w - 1, f->id, f->address, (long)f->address + fw - 1);
    }
    if (o && !changed(o, n, "fixtureType") && !changed(o, n, "universe") && !changed(o, n, "address")) {
        AP_STR(P("/fixture/%u/name", id), "name");
        return;
    }
    AP_INT(P("/fixture/%u/fixture_type", id), "fixtureType");   /* first: creates it */
    AP_STR(P("/fixture/%u/name", id), "name");
    AP_INT(P("/fixture/%u/universe", id), "universe");
    AP_INT(P("/fixture/%u/address", id), "address");
}

static void apply_group(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_group(Sh, id) < 0) o = NULL;
    ap(P("/group/%u/name", id), tree_str(S(n, "name")));   /* creates it */
    int gi = find_group(Sh, id);
    if (gi < 0) return;
    yyjson_val *ol = F(o, "lines"), *nl = F(n, "lines");
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(nl, i, cnt, v) {
        yyjson_val *ov = (ol && (int)i < Sh->groups[gi].n_lines) ? yyjson_arr_get(ol, i) : NULL;
        if ((int)i >= Sh->groups[gi].n_lines) ov = NULL;
        yyjson_val *oo = o, *nn = n;
        o = ov; n = v;
        AP_BOOL(P("/group/%u/lines/%zu/plus", id, i), "plus");
        AP_STR(P("/group/%u/lines/%zu/target", id, i), "target");
        AP_INT(P("/group/%u/lines/%zu/from", id, i), "from");
        AP_BOOL(P("/group/%u/lines/%zu/thru", id, i), "thru");
        AP_INT(P("/group/%u/lines/%zu/to", id, i), "to");
        o = oo; n = nn;
    }
    for (int k = Sh->groups[gi].n_lines - 1; k >= (int)yyjson_arr_size(nl) && !g_failed; k--)
        del(P("/group/%u/lines/%d", id, k));
}

static void apply_preset(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_preset(Sh, id) < 0) o = NULL;
    ap(P("/preset/%u/name", id), tree_str(S(n, "name")));
    AP_STR(P("/preset/%u/scope", id), "scope");
    int pi = find_preset(Sh, id);
    if (pi < 0 || g_failed) return;
    const preset_t *p = &Sh->presets[pi];
    triple_t *m = malloc(sizeof(triple_t) * (size_t)(p->n_vals + 1));
    int nm = p->n_vals;
    for (int k = 0; k < nm; k++) m[k] = (triple_t){ p->vals[k].fixture_id, p->vals[k].sub_id, p->vals[k].channel_type };
    apply_values(P("/preset/%u", id), F(o, "values"), F(n, "values"), m, nm);
    free(m);
}

static void apply_cuelist(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    if (find_cuelist(SHOW(), id) < 0) o = NULL;
    ap(P("/cuelist/%u/name", id), tree_str(S(n, "name")));
    AP_STR(P("/cuelist/%u/mode", id), "mode");
    AP_STR(P("/cuelist/%u/tracking", id), "tracking");
    AP_NUM(P("/cuelist/%u/fade", id), "fadeSec");
    AP_NUM(P("/cuelist/%u/off_fade", id), "offFadeSec");
    AP_BOOL(P("/cuelist/%u/tc_en", id), "tcEnabled");
    AP_NUM(P("/cuelist/%u/tc_offset", id), "tcOffset");
}

static void apply_cue(dmx_id_t cl, double cue, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    int ci = find_cuelist(Sh, cl);
    if (ci < 0) return failf("unknown cuelist %u", cl);
    if (find_cue(&Sh->cuelists[ci], (float)cue) < 0) o = NULL;
    const char *base = P("/cuelist/%u/cues/%s", cl, cue_str(cue));
    char b[96];
    snprintf(b, sizeof b, "%s", base);
    ap(P("%s/name", b), tree_str(S(n, "name")));   /* creates it */
    AP_NUM(P("%s/fade", b), "fadeSec");
    AP_NUM(P("%s/delay", b), "delaySec");
    AP_NUM(P("%s/follow", b), "autoFollowSec");
    AP_NUM(P("%s/time", b), "timeSec");
    int qi = find_cue(&Sh->cuelists[ci], (float)cue);
    if (qi < 0 || g_failed) return;
    const cue_t *c = &Sh->cuelists[ci].cues[qi];
    triple_t *m = malloc(sizeof(triple_t) * (size_t)(c->n_entries + 1));
    int nm = c->n_entries;
    for (int k = 0; k < nm; k++) m[k] = (triple_t){ c->entries[k].fixture_id, c->entries[k].sub_id, c->entries[k].channel_type };
    apply_values(b, F(o, "values"), F(n, "values"), m, nm);
    free(m);
}

static void apply_effect(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    dmx_show_t *Sh = SHOW();
    if (find_effect(Sh, id) < 0) o = NULL;
    ap(P("/effect/%u/name", id), tree_str(S(n, "name")));
    /* speedHz fans out to every unbound row in the model, so rows' own
       rates are written after it whenever it changed: the record wins. */
    int speed = changed(o, n, "speedHz");
    if (speed) ap(P("/effect/%u/speed", id), tree_num(N(n, "speedHz")));
    int ei = find_effect(Sh, id);
    if (ei < 0) return;
    yyjson_val *orows = F(o, "rows"), *nrows = F(n, "rows");
    size_t i, cnt;
    yyjson_val *v;
    yyjson_arr_foreach(nrows, i, cnt, v) {
        yyjson_val *ov = (orows && (int)i < Sh->effects[ei].n_rows) ? yyjson_arr_get(orows, i) : NULL;
        if ((int)i >= Sh->effects[ei].n_rows) ov = NULL;
        yyjson_val *oo = o, *nn = n;
        o = ov; n = v;
        AP_INT(P("/effect/%u/rows/%zu/group", id, i), "group");
        AP_INT(P("/effect/%u/rows/%zu/channel_type", id, i), "channelType");
        AP_STR(P("/effect/%u/rows/%zu/curve", id, i), "curve");
        AP_NUM(P("/effect/%u/rows/%zu/origin", id, i), "curveOrigin");
        if (speed || changed(o, n, "rateHz")) ap(P("/effect/%u/rows/%zu/rate_hz", id, i), tree_num(N(n, "rateHz")));
        AP_NUM(P("/effect/%u/rows/%zu/size", id, i), "size");
        AP_STR(P("/effect/%u/rows/%zu/mode", id, i), "mode");
        AP_STR(P("/effect/%u/rows/%zu/direction", id, i), "direction");
        AP_INT(P("/effect/%u/rows/%zu/buddying", id, i), "buddying");
        AP_INT(P("/effect/%u/rows/%zu/wings", id, i), "wings");
        AP_NUM(P("/effect/%u/rows/%zu/offset", id, i), "offset");
        AP_NUM(P("/effect/%u/rows/%zu/swing", id, i), "swing");
        AP_NUM(P("/effect/%u/rows/%zu/seed", id, i), "seed");
        AP_NUM(P("/effect/%u/rows/%zu/width", id, i), "width");
        AP_INT(P("/effect/%u/rows/%zu/master", id, i), "master");
        o = oo; n = nn;
    }
    for (int k = Sh->effects[ei].n_rows - 1; k >= (int)yyjson_arr_size(nrows) && !g_failed; k--)
        del(P("/effect/%u/rows/%d", id, k));
}

static void apply_sm(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    (void)o;
    ap(P("/speedmaster/%u/name", id), tree_str(S(n, "name")));
}

static void apply_uni(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    AP_STR(P("/universe/%u/name", id), "name");
}

static void apply_iface(dmx_id_t id, yyjson_val *o, yyjson_val *n)
{
    if (find_iface(SHOW(), id) < 0) o = NULL;
    long long u = I(n, "universe");
    if (u < 1 || u > DMX_MAX_UNIVERSES) return failf("universe %lld is out of range (1..%d)", u, DMX_MAX_UNIVERSES);
    ap(P("/interface/%u/name", id), tree_str(S(n, "name")));
    AP_BOOL(P("/interface/%u/enabled", id), "enabled");
    AP_STR(P("/interface/%u/protocol", id), "protocol");
    AP_STR(P("/interface/%u/host", id), "host");
    AP_INT(P("/interface/%u/port", id), "port");
    AP_INT(P("/interface/%u/net", id), "net");
    AP_INT(P("/interface/%u/subnet", id), "subnet");
    AP_INT(P("/interface/%u/art_universe", id), "artUniverse");
    AP_INT(P("/interface/%u/universe", id), "universe");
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
        entry_t *e = kv_set(key, json, yyjson_read(json, strlen(json), 0), rev);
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
    else if (kind == K_EFFECT) keys[0] = P("dmx/effect/%u/size", id);
    else if (kind == K_SM) keys[0] = P("dmx/speed-master/%u/bpm", id);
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

static void apply_live(const rkey_t *k, yyjson_val *v, int initial)
{
    dmx_show_t *Sh = SHOW();
    switch (k->k) {
    case K_GM: ap("/master/grand", tree_num(yyjson_get_num(v))); break;
    case K_BLACKOUT: ap("/master/blackout", tree_bool(yyjson_get_bool(v))); break;
    case K_GROUP_MASTER: ap(P("/master/%u", k->id), tree_num(yyjson_get_num(v))); break;
    case K_CL_LEVEL:
        if (find_cuelist(Sh, k->id) < 0) break;               /* applied when the cuelist arrives */
        if (!initial) engine_ready();
        ap(P("/cuelist/%u/level", k->id), tree_num(yyjson_get_num(v)));
        break;
    case K_CL_CURRENT: {
        if (find_cuelist(Sh, k->id) < 0) break;
        double cue = yyjson_get_num(v);
        if (!initial) engine_ready();
        if (initial) {
            /* restore, not act: snap to the cue (no engine yet: the fresh
               compile re-applies it, see rec_on_compiled) */
            int ci = find_cuelist(Sh, k->id);
            if (cue > 0 && find_cue(&Sh->cuelists[ci], (float)cue) < 0) { failf("unknown cue %s", cue_str(cue)); break; }
            if (tree_engine(H.tree)) {
                if (cue > 0) dmx_show_cuelist_snap(tree_engine(H.tree), k->id, (float)cue);
                else dmx_show_cuelist_off(tree_engine(H.tree), k->id);
            }
            break;
        }
        ap(P("/cuelist/%u/current", k->id), tree_num(cue));
        if (!g_failed) note_take(k->id, cue);
        break;
    }
    case K_EFFECT_SIZE:
        if (find_effect(Sh, k->id) < 0) break;
        if (!initial) engine_ready();
        ap(P("/effect/%u/size", k->id), tree_num(yyjson_get_num(v)));
        break;
    case K_SM_BPM:
        if (find_speedmaster(Sh, k->id) < 0) break;
        ap(P("/speedmaster/%u/bpm", k->id), tree_num(yyjson_get_num(v)));
        break;
    case K_PROG:
        if (!initial) engine_ready();
        ap(P("/programmer/values/%u/%d/%u", k->id, k->sub, k->ct), tree_num(yyjson_get_num(v)));
        break;
    case K_TC_SOURCE: ap("/timecode/source", tree_str(yyjson_get_str(v))); break;
    case K_TC_FPS: ap("/timecode/fps", tree_num(yyjson_get_num(v))); break;
    case K_TC_RUNNING: ap("/timecode/running", tree_bool(yyjson_get_bool(v))); break;
    case K_TC_POSITION: ap("/timecode/position", tree_num(yyjson_get_num(v))); break;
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
    case K_SM: return find_speedmaster(Sh, k->id) >= 0;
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

static const char *object_path(const rkey_t *k)
{
    switch (k->k) {
    case K_FAMILY: return P("/family/%u", k->id);
    case K_CT: return P("/channel_type/%u", k->id);
    case K_FT: return P("/fixture_type/%u", k->id);
    case K_FIX: return P("/fixture/%u", k->id);
    case K_GROUP: return P("/group/%u", k->id);
    case K_PRESET: return P("/preset/%u", k->id);
    case K_SM: return P("/speedmaster/%u", k->id);
    case K_EFFECT: return P("/effect/%u", k->id);
    case K_CL: return P("/cuelist/%u", k->id);
    case K_CUE: return P("/cuelist/%u/cues/%s", k->id, cue_str(k->cue));
    case K_UNI: return P("/universe/%u", k->id);
    case K_IFACE: return P("/interface/%u", k->id);
    default: return NULL;
    }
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
    case K_SM: apply_sm(k->id, o, n); break;
    case K_EFFECT: apply_effect(k->id, o, n); break;
    case K_CL: apply_cuelist(k->id, o, n); break;
    case K_CUE: apply_cue(k->id, k->cue, o, n); break;
    case K_UNI: apply_uni(k->id, o, n); break;
    case K_IFACE: apply_iface(k->id, o, n); break;
    default: apply_live(k, n, initial); return;
    }
    if (!g_failed && !existed && (k->k == K_CL || k->k == K_EFFECT || k->k == K_SM)) apply_pending(k->k, k->id);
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
}

static void unapply(const rkey_t *k, const char *key)
{
    (void)key;
    const char *path = object_path(k);
    switch (k->k) {
    case K_FAMILY: case K_CT: case K_FT: case K_GROUP: case K_PRESET: case K_SM: case K_EFFECT:
    case K_CUE: case K_UNI: case K_IFACE: case K_FIX: case K_CL:
        if (object_exists(k) || k->k == K_UNI) del(path);
        break;
    default: break;
    }
    char **keys;
    int n = 0;
    switch (k->k) {
    case K_GROUP: remove_key_cascade(P("dmx/group/%u/master", k->id)); ap(P("/master/%u", k->id), tree_num(1)); break;
    case K_EFFECT: remove_key_cascade(P("dmx/effect/%u/size", k->id)); break;
    case K_SM: remove_key_cascade(P("dmx/speed-master/%u/bpm", k->id)); break;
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
    case K_GM: ap("/master/grand", tree_num(1)); break;
    case K_BLACKOUT: ap("/master/blackout", tree_bool(0)); break;
    case K_GROUP_MASTER: ap(P("/master/%u", k->id), tree_num(1)); break;
    case K_CL_LEVEL: if (find_cuelist(SHOW(), k->id) >= 0) ap(P("/cuelist/%u/level", k->id), tree_num(1)); break;
    case K_CL_CURRENT:
        if (find_cuelist(SHOW(), k->id) >= 0) {
            ap(P("/cuelist/%u/current", k->id), tree_num(0));
            note_take(k->id, 0);
        }
        break;
    case K_EFFECT_SIZE: if (find_effect(SHOW(), k->id) >= 0) ap(P("/effect/%u/size", k->id), tree_num(0)); break;
    case K_SM_BPM: if (find_speedmaster(SHOW(), k->id) >= 0) ap(P("/speedmaster/%u/bpm", k->id), tree_num(120)); break;
    case K_PROG: del(P("/programmer/values/%u/%d/%u", k->id, k->sub, k->ct)); break;
    case K_TC_SOURCE: ap("/timecode/source", tree_str("off")); break;
    case K_TC_FPS: ap("/timecode/fps", tree_num(30)); break;
    case K_TC_RUNNING: ap("/timecode/running", tree_bool(0)); break;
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
    else if (k->k <= K_IFACE && object_exists(k) && object_path(k)) del(object_path(k));
    else if (k->k > K_IFACE) unapply(k, key);
    (void)bad;
    if (g_failed) LOG("rollback of %s: %s", key, g_err);
    g_failed = 0;
}

int rec_put(const char *key, const char *raw, uint64_t rev)
{
    kv_note_rev(rev);
    entry_t *e = kv_find(key);
    if (e && rev && rev <= e->rev) return 0;                 /* stale or repeated */
    prop_t p = schema_prop(key);
    if (!p.schema) return 0;                                 /* not ours to apply */
    rkey_t k = parse_key(key);
    if (p.read_only || k.k == K_CL_LIVE || k.k == K_TC_LIVE || k.k == K_STATUS) {
        /* our own output from a previous run */
        entry_t *o = kv_set(key, raw, yyjson_read(raw, strlen(raw), 0), rev);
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
        kv_set(key, fixed, norm, r2);
        free(fixed);
    } else {
        kv_set(key, raw, norm, rev);
    }
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    return 0;
}

static int write_impl(const char *key, const char *json, int initial, char *err, size_t errcap)
{
    prop_t p = schema_prop(key);
    rkey_t k = parse_key(key);
    if (!p.schema || p.read_only) { snprintf(err, errcap, "%s: not a writable key", key); return -1; }
    int coerced = 0;
    yyjson_doc *norm = validate(key, &k, &p, json, &coerced, err, errcap);
    if (!norm) return -1;
    entry_t *e = kv_find(key);
    yyjson_val *prev = e && e->doc ? yyjson_doc_get_root(e->doc) : NULL;
    begin();
    apply(&k, prev, yyjson_doc_get_root(norm), initial);
    if (g_failed) {
        snprintf(err, errcap, "%s: %s", key, g_err);
        rollback(&k, key, prev, NULL);
        yyjson_doc_free(norm);
        return -1;
    }
    char *out = yyjson_write(norm, 0, NULL);
    uint64_t rev = kv_put_own(key, coerced ? out : json);
    kv_set(key, coerced ? out : json, norm, rev);
    free(out);
    if (k.k == K_CL_CURRENT) rec_publish_live(k.id, 0);
    return 0;
}

int rec_write(const char *key, const char *json, char *err, size_t errcap)
{
    return write_impl(key, json, 0, err, errcap);
}

int rec_import(const char *key, const char *json, char *err, size_t errcap)
{
    return write_impl(key, json, 1, err, errcap);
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
    return rev;
}

const char *rec_set(const char *key, const char *json, int merge, int create,
                    char **out, uint64_t *rev, char *err, size_t errcap)
{
    *out = NULL;
    *rev = 0;
    prop_t p = schema_prop(key);
    rkey_t k = parse_key(key);
    if (!p.schema) { snprintf(err, errcap, "%s is not a key of dmx", key); return "invalid"; }
    if (p.read_only || k.k == K_CL_LIVE || k.k == K_TC_LIVE || k.k == K_STATUS) {
        snprintf(err, errcap, "%s is read-only", key);
        return "read-only";
    }
    entry_t *e = kv_find(key);
    if (!json) {
        *rev = rec_remove(key);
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
    int bad = write_impl(key, json, 0, err, errcap) < 0;
    e = kv_find(key);
    if (!bad) {
        *out = strdup(e && e->raw ? e->raw : json);
        *rev = e ? e->rev : 0;
    }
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
    kv_set(k2, json, yyjson_read(json, strlen(json), 0), rev);
    note_take(cl, cue);
    rec_publish_live(cl, 0);
}

static void reapply_live(entry_t *e, void *arg)
{
    (void)arg;
    if (e->output || !e->doc) return;
    rkey_t k = parse_key(e->key);
    if (k.k != K_CL_LEVEL && k.k != K_EFFECT_SIZE && k.k != K_CL_CURRENT) return;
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

/* ── objects the GDTF import created → records ──────────────────────── */
void rec_publish_object(const char *kind, dmx_id_t id)
{
    dmx_show_t *Sh = SHOW();
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    char key[96];
    if (!strcmp(kind, "family")) {
        int i = find_fam(Sh, id);
        if (i < 0) goto out;
        yyjson_mut_obj_add_strcpy(d, o, "name", Sh->families[i].name);
        yyjson_mut_obj_add_str(d, o, "blend", blend_str(Sh->families[i].default_blend));
        yyjson_mut_obj_add_bool(d, o, "reactGm", Sh->families[i].react_gm);
        snprintf(key, sizeof key, "dmx/family/%u", id);
    } else if (!strcmp(kind, "channel-type")) {
        int i = find_chtype(Sh, id);
        if (i < 0) goto out;
        chtype_t *c = &Sh->chtypes[i];
        yyjson_mut_obj_add_strcpy(d, o, "name", c->name);
        yyjson_mut_obj_add_uint(d, o, "family", c->family);
        yyjson_mut_obj_add_str(d, o, "blend", blend_str(c->blend));
        yyjson_mut_obj_add_bool(d, o, "reactGm", c->react_gm);
        yyjson_mut_obj_add_real(d, o, "defaultValue", c->default_value);
        snprintf(key, sizeof key, "dmx/channel-type/%u", id);
    } else if (!strcmp(kind, "fixture-type")) {
        int i = find_ft(Sh, id);
        if (i < 0) goto out;
        ft_t *ft = &Sh->ftypes[i];
        yyjson_mut_obj_add_strcpy(d, o, "name", ft->name);
        yyjson_mut_obj_add_strcpy(d, o, "image", ft->image);
        yyjson_mut_val *gobos = yyjson_mut_arr(d);
        for (int g = 0; g < ft->n_gobos; g++) {
            yyjson_mut_val *go = yyjson_mut_arr_add_obj(d, gobos);
            yyjson_mut_obj_add_strcpy(d, go, "name", ft->gobos[g].name);
            yyjson_mut_obj_add_strcpy(d, go, "image", ft->gobos[g].image);
        }
        yyjson_mut_obj_add_val(d, o, "gobos", gobos);
        yyjson_mut_val *chans = yyjson_mut_arr(d);
        for (int c = 0; c < ft->n_chans; c++) {
            ft_chan_t *ch = &ft->chans[c];
            yyjson_mut_val *co = yyjson_mut_arr_add_obj(d, chans);
            yyjson_mut_obj_add_uint(d, co, "channelType", ch->channel_type);
            yyjson_mut_obj_add_int(d, co, "subId", ch->sub_id);
            yyjson_mut_obj_add_int(d, co, "dmxChannel", ch->dmx_channel);
            yyjson_mut_obj_add_str(d, co, "res", res_str(ch->res));
            yyjson_mut_obj_add_bool(d, co, "invert", ch->invert);
            yyjson_mut_obj_add_real(d, co, "defaultValue", ch->default_value);
        }
        yyjson_mut_obj_add_val(d, o, "channels", chans);
        snprintf(key, sizeof key, "dmx/fixture-type/%u", id);
    } else goto out;
    {
        char *json = yyjson_mut_write(d, 0, NULL);
        prop_t p = schema_prop(key);
        yyjson_doc *in = yyjson_read(json, strlen(json), 0);
        char e[200];
        yyjson_doc *norm = p.schema ? schema_check(yyjson_doc_get_root(in), p.schema, 1, NULL, e, sizeof e) : NULL;
        yyjson_doc_free(in);
        if (!norm) LOG("import: %s: %s", key, e);
        else {
            uint64_t rev = kv_put_own(key, json);
            kv_set(key, json, norm, rev);
        }
        free(json);
    }
out:
    yyjson_mut_doc_free(d);
}

/* ── reset (a show load) ────────────────────────────────────────────── */
static void forget_input(entry_t *e, void *arg)
{
    (void)arg;
    if (!e->output) kv_forget(e->key);
}

void rec_reset(void)
{
    tree_reset(H.tree);
    kv_each("dmx/", forget_input, NULL);
    memset(g_takes, 0, sizeof g_takes);
}

/* ── per-frame outputs ──────────────────────────────────────────────── */
static char g_status_last[512];
static int64_t g_tc_frame = -1;
static int g_tc_running = -1;
static char g_tc_source[8];

static void put_output(const char *key, const char *json)
{
    uint64_t rev = kv_put_own(key, json);
    entry_t *e = kv_set(key, json, yyjson_read(json, strlen(json), 0), rev);
    e->output = 1;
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
    char unis[160] = "";
    uint32_t nu = se ? dmx_show_num_universes(se) : 0;
    for (uint32_t u = 1; u <= nu && strlen(unis) < sizeof unis - 8; u++)
        snprintf(unis + strlen(unis), sizeof unis - strlen(unis), "%s%u", u > 1 ? "," : "", u);
    int outputs = 0;
    for (int i = 0; i < Sh->n_ifaces; i++) {
        iface_t *f = &Sh->interfaces[i];
        if (!f->enabled || !se || f->universe < 1 || f->universe > nu) continue;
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
    for (uint32_t u = 1; u <= nu; u++) yyjson_mut_arr_add_uint(d, ua, u);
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
