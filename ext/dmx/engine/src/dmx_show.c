/* dmx_show — high-level lighting data model, compiled to dmxe (the DAG engine).
 *
 * See dmx_show.h for the architecture overview and terminology.
 *
 * Three layers:
 *   1. show storage  — operator-editable object arrays (§Edit),
 *   2. compile       — walk the show → emit dmxe nodes into one arena,
 *   3. live controls — write live arena scalars / value buffers between
 *                      ticks (no graph rebuild).
 *
 * Per-attribute pipeline (one arena slot per fixture channel), recomputed
 * from scratch every tick so effects never accumulate:
 *
 *     vals[i] = base[i]                                 (node_copy)
 *     for cuelist c in priority order (lowest first):
 *         cl[c][i] = xfade(fbuf[c][i], to[c][i], c) * level_c   (cuelist+scale)
 *         vals[i]  = blend(vals[i], cl[c][i])         (HTP=max LTP=copy MIN/MULT)
 *     out[i] = vals[i]                                  (node_copy)
 *     effects: pixels, then the rows that set a level (absolute, attracted)
 *     programmer: out[i] = its value where it has one   (LTP-replace)
 *     effect rows that change the level there is (relative, scale)
 *     if reactGM[i]:  wire[w(i)] = quantize8(out[i] * gm)
 *     else:           wire[w(i)] = quantize8(out[i])
 *
 * cuelist "from" (fbuf[c]) is a snapshot of vals taken at go time, so a go
 * always crossfades from the current live value. to[c] holds the loaded
 * cue's target; goto() reloads it in the arena (live) and re-plays.
 */

#include "dmx_show.h"
#include "dmx_show_internal.h"

#include <math.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ── error helpers ─────────────────────────────────────────────────── */
static void set_err(dmx_show_t *s, const char *msg)
{ if (s) snprintf(s->error, sizeof(s->error), "%s", msg); }
static dmx_id_t fail(dmx_show_t *s, const char *msg)
{ set_err(s, msg); return DMX_ID_NONE; }
static int fail_i(dmx_show_t *s, const char *msg)
{ set_err(s, msg); return -1; }

/* ── growing lists (dmx_show_internal.h "caps") ─────────────────────── */
int show_grow(void **arr, int *cap, int n, int max, size_t size)
{
    if (n < *cap) return 0;
    if (n >= max) return -1;
    int ncap = *cap ? *cap * 2 : 4;
    if (ncap > max) ncap = max;
    char *p = (char *)realloc(*arr, (size_t)ncap * size);
    if (!p) return -2;
    memset(p + (size_t)*cap * size, 0, (size_t)(ncap - *cap) * size);
    *arr = p;
    *cap = ncap;
    return 0;
}

/* Room for item n of a list, or return failfn(s, "<what>: cap reached" /
   "<what>: out of memory"): `fail` in a function returning an id, `fail_i`
   in one returning an int. */
#define ROOM(failfn, s, what, arr, cap, n, max) do {                          \
        int rc_;                                                               \
        SHOW_ROOM(rc_, arr, cap, n, max);                                      \
        if (rc_ == -1) return failfn(s, what ": cap reached");                \
        if (rc_ < 0) return failfn(s, what ": out of memory");                \
    } while (0)

/* Remove item i of a list of n: the rest moves down and the freed last slot
   is zeroed (it never shares an item's own lists with its neighbour). */
static void drop_at(void *arr, int *n, int i, size_t size)
{
    char *a = (char *)arr;
    memmove(a + (size_t)i * size, a + (size_t)(i + 1) * size, (size_t)(*n - i - 1) * size);
    (*n)--;
    memset(a + (size_t)*n * size, 0, size);
}

/* ── value lists (chan_val_t: sorted, one entry per channel) ────────── */
/* Where the channel is in the list of n, or belongs (*at); 1 when it is there. */
static int val_find(const chan_val_t *v, int n, dmx_id_t fix, int sub, dmx_id_t ct, int *at)
{
    int lo = 0, hi = n;
    while (lo < hi) {
        int mid = lo + (hi - lo) / 2;
        const chan_val_t *m = &v[mid];
        if (m->fixture_id != fix ? m->fixture_id < fix : m->sub_id != sub ? m->sub_id < sub : m->channel_type < ct)
            lo = mid + 1;
        else hi = mid;
    }
    *at = lo;
    return lo < n && v[lo].fixture_id == fix && v[lo].sub_id == sub && v[lo].channel_type == ct;
}

/* Set a channel's value: replaced, or added in its place. 0, or show_grow's
   failure (-1 the cap, -2 no memory). */
static int val_set(chan_val_t **v, int *n, int *cap, int max, dmx_id_t fix, int sub, dmx_id_t ct, float value)
{
    int at, rc;
    if (val_find(*v, *n, fix, sub, ct, &at)) { (*v)[at].value = value; return 0; }
    SHOW_ROOM(rc, *v, *cap, *n, max);
    if (rc < 0) return rc;
    memmove(*v + at + 1, *v + at, (size_t)(*n - at) * sizeof **v);
    (*v)[at] = (chan_val_t){ fix, sub, ct, value };
    (*n)++;
    return 0;
}

/* Remove a channel's value; 0 when it was not there. */
static int val_del(chan_val_t *v, int *n, dmx_id_t fix, int sub, dmx_id_t ct)
{
    int at;
    if (!val_find(v, *n, fix, sub, ct, &at)) return 0;
    drop_at(v, n, at, sizeof *v);
    return 1;
}

static void ft_free(ft_t *f)            { free(f->chans); free(f->gobos); }
static void group_free(group_t *g)      { free(g->lines); }
static void preset_free(preset_t *p)    { free(p->vals); }
static void cue_free(cue_t *c)          { free(c->entries); free(c->fx); }
static void effect_free(effect_t *e)    { free(e->rows); free(e->areas); }
static void cuelist_free(cuelist_t *cl)
{
    for (int i = 0; i < cl->n_cues; i++) cue_free(&cl->cues[i]);
    free(cl->cues);
}

/* ── lifecycle ─────────────────────────────────────────────────────── */
dmx_show_t *dmx_show_create(void)
{
    dmx_show_t *s = (dmx_show_t *)calloc(1, sizeof(dmx_show_t));
    if (s) s->bpm = 120.0f;
    return s;
}

void dmx_show_destroy(dmx_show_t *s)
{
    if (!s) return;
    for (int i = 0; i < s->n_ftypes; i++) ft_free(&s->ftypes[i]);
    for (int i = 0; i < s->n_groups; i++) group_free(&s->groups[i]);
    for (int i = 0; i < s->n_presets; i++) preset_free(&s->presets[i]);
    for (int i = 0; i < s->n_cuelists; i++) cuelist_free(&s->cuelists[i]);
    for (int i = 0; i < s->n_effects; i++) effect_free(&s->effects[i]);
    free(s->chtypes); free(s->ftypes); free(s->fixtures); free(s->groups);
    free(s->presets); free(s->cuelists); free(s->effects); free(s->prog);
    free(s->follows);
    free(s);
}
const char *dmx_show_error(const dmx_show_t *s)
{ return (s && s->error[0]) ? s->error : NULL; }

/* ── universes (names for console display) ─────────────────────────── */
const char *dmx_show_universe_name(const dmx_show_t *s, uint32_t universe)
{
    static char fallback[48];
    if (!s || universe < 1 || universe > CAP_UNI || !s->uni_name[universe - 1][0]) {
        snprintf(fallback, sizeof fallback, "Universe %u", universe);
        return fallback;
    }
    return s->uni_name[universe - 1];
}
void dmx_show_universe_set_name(dmx_show_t *s, uint32_t universe, const char *name)
{
    if (!s || universe < 1 || universe > CAP_UNI || !name) return;
    snprintf(s->uni_name[universe - 1], sizeof s->uni_name[universe - 1], "%.47s", name);
}

/* ── DMX output interfaces ────────────────────────────────────────── */
int find_iface(const dmx_show_t *s, dmx_id_t id)
{ for (int i = 0; i < s->n_ifaces; i++) if (s->interfaces[i].id == id) return i; return -1; }

dmx_id_t dmx_show_interface_add(dmx_show_t *s, dmx_id_t id, const char *name,
                                 const char *protocol, const char *host,
                                 uint16_t dst_port, int net, int subnet,
                                 int art_uni, int universe)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE || find_iface(s, id) >= 0)
        return fail(s, "interface: duplicate id");
    if (s->n_ifaces >= CAP_IFACES)
        return fail(s, "interface: cap reached");
    if (universe < 1 || universe > DMX_MAX_UNIVERSES)
        return fail(s, "interface: source universe 1..DMX_MAX_UNIVERSES");
    iface_t *ifc = &s->interfaces[s->n_ifaces];
    memset(ifc, 0, sizeof *ifc);
    ifc->id = id;
    snprintf(ifc->name, sizeof ifc->name, "%.63s",
             name && name[0] ? name : "Interface");
    snprintf(ifc->protocol, sizeof ifc->protocol, "%.15s",
             protocol && protocol[0] ? protocol : "artnet");
    ifc->enabled = 1;
    /* default Art-Net destination: the 2.x.x.x broadcast (Art-Net spec). */
    snprintf(ifc->host, sizeof ifc->host, "%.45s",
             host && host[0] ? host : "2.255.255.255");
    ifc->dst_port = dst_port ? dst_port : 6454;
    ifc->net     = (uint8_t)(net < 0 ? 0 : net > 127 ? 127 : net);
    ifc->subnet  = (uint8_t)(subnet < 0 ? 0 : subnet > 15 ? 15 : subnet);
    ifc->art_uni = (uint8_t)(art_uni < 0 ? 0 : art_uni > 15 ? 15 : art_uni);
    ifc->universe = (uint8_t)universe;
    return s->interfaces[s->n_ifaces++].id;
}

int dmx_show_delete_interface(dmx_show_t *s, dmx_id_t id)
{
    int i = find_iface(s, id);
    if (i < 0) return fail_i(s, "interface: not found");
    for (int k = i; k < s->n_ifaces - 1; k++) s->interfaces[k] = s->interfaces[k + 1];
    s->n_ifaces--;
    return 0;
}

/* ── tempo ────────────────────────────────────────────────────────── */
void dmx_show_set_bpm(dmx_show_t *s, float bpm)
{ if (s) s->bpm = !(bpm >= 0.0f) ? 0.0f : bpm > 1000.0f ? 1000.0f : bpm; }

/* ── fields of effects that follow another value ──────────────────── */
/* None of them is compiled. The ranges are the record's (manifest.json), but a followed speed may stand still. */
static const struct { const char *name; size_t at; float lo, hi; } FOLLOW[] = {
    { "speedHz",     0,                                    0.0f,  20.0f },     /* the effect's, the others a row's */
    { "size",        offsetof(dmx_effect_row_t, size),     0.0f,  1.0f },
    { "curveOrigin", offsetof(dmx_effect_row_t, origin),   0.0f,  1.0f },
    { "rate",        offsetof(dmx_effect_row_t, rate),     0.25f, 16.0f },
    { "phase",       offsetof(dmx_effect_row_t, phase),    0.0f,  1.0f },
    { "offset",      offsetof(dmx_effect_row_t, offset),   0.0f,  1.0f },
    { "swing",       offsetof(dmx_effect_row_t, swing),    0.0f,  0.95f },
    { "seed",        offsetof(dmx_effect_row_t, seed),     0.0f,  1.0f },
    { "width",       offsetof(dmx_effect_row_t, width),    0.0f,  1.0f },
};
#define FOLLOW_SPEED 0

int dmx_show_effect_follow(dmx_show_t *s, dmx_id_t eff_id, const char *field,
                           dmx_id_t group_id, dmx_id_t channel_type, float value)
{
    int f = (int)(sizeof FOLLOW / sizeof *FOLLOW), i = 0, rc;
    while (--f >= 0 && strcmp(FOLLOW[f].name, field)) {}
    if (!s || f < 0 || !group_id != !channel_type || (f == FOLLOW_SPEED && group_id)) return -1;
    while (i < s->n_follows && !(s->follows[i].effect_id == eff_id && s->follows[i].field == f
                                 && s->follows[i].group_id == group_id && s->follows[i].channel_type == channel_type)) i++;
    if (isnan(value)) {
        if (i == s->n_follows) return 0;
        drop_at(s->follows, &s->n_follows, i, sizeof *s->follows);
        return 1;
    }
    value = value < FOLLOW[f].lo ? FOLLOW[f].lo : value > FOLLOW[f].hi ? FOLLOW[f].hi : value;
    if (i == s->n_follows) {
        SHOW_ROOM(rc, s->follows, s->cap_follows, s->n_follows, CAP_FOLLOWS);
        if (rc < 0) return -1;
        s->follows[s->n_follows++] = (follow_t){ eff_id, group_id, channel_type, f, value };
        return 1;
    }
    if (s->follows[i].value == value) return 0;
    s->follows[i].value = value;
    return 1;
}

/* A row of an effect with what follows put in; its own values win over those of every row. */
static dmx_effect_row_t row_followed(const dmx_show_t *s, dmx_id_t eff_id, dmx_effect_row_t row)
{
    const dmx_id_t group = row.group_id, type = row.channel_type;
    for (int own = 0; own < 2; own++)
        for (int i = 0; i < s->n_follows; i++) {
            const follow_t *f = &s->follows[i];
            if (f->effect_id != eff_id || f->field == FOLLOW_SPEED || own != (f->group_id != 0)) continue;
            if (own && (f->group_id != group || f->channel_type != type)) continue;
            memcpy((char *)&row + FOLLOW[f->field].at, &f->value, sizeof f->value);
        }
    return row;
}

/* ── id lookup (by id) ────────────────────────────────────────────── */
int find_fam    (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_families;i++) if(s->families[i].id==id) return i; return -1; }
int find_chtype (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_chtypes;i++) if(s->chtypes[i].id==id) return i; return -1; }
int find_ft     (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_ftypes;i++) if(s->ftypes[i].id==id) return i; return -1; }
int find_fix    (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_fixtures;i++) if(s->fixtures[i].id==id) return i; return -1; }
int find_group  (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_groups;i++) if(s->groups[i].id==id) return i; return -1; }
int find_preset (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_presets;i++) if(s->presets[i].id==id) return i; return -1; }
int find_cuelist(const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_cuelists;i++) if(s->cuelists[i].id==id) return i; return -1; }
int find_effect (const dmx_show_t *s, dmx_id_t id){ for(int i=0;i<s->n_effects;i++) if(s->effects[i].id==id) return i; return -1; }

int find_cue(cuelist_t *cl, float cue_id)
{
    int best = -1; float bestd = 1e30f;
    for (int i = 0; i < cl->n_cues; i++) {
        float d = fabsf(cl->cues[i].cue_id - cue_id);
        if (d < bestd) { bestd = d; best = i; }
    }
    /* only an actual match: writing to a missing cue id must NOT silently
       hit the nearest cue (that merged "cue 2" writes into cue 1) */
    return bestd < 0.001f ? best : -1;
}

/* ── channel families & channel types ─────────────────────────────── */
dmx_id_t dmx_show_add_family(dmx_show_t *s, dmx_id_t id, const char *name,
                             dmx_blend_t default_blend, int react_gm)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "family: id 0 invalid");
    if (s->n_families >= CAP_FAMILIES) return fail(s, "family: cap reached");
    if (find_fam(s, id) >= 0) return fail(s, "family: duplicate id");
    fam_t *f = &s->families[s->n_families++];
    f->id = id; f->default_blend = default_blend; f->react_gm = react_gm ? 1 : 0;
    snprintf(f->name, sizeof(f->name), "%s", name ? name : "");
    return id;
}

dmx_id_t dmx_show_add_channel_type(dmx_show_t *s, dmx_id_t id,
                                   dmx_id_t family_id, const char *name,
                                   dmx_blend_t blend, int react_gm,
                                   float default_value)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "ctype: id 0 invalid");
    if (find_fam(s, family_id) < 0) return fail(s, "ctype: unknown family");
    if (find_chtype(s, id) >= 0) return fail(s, "ctype: duplicate id");
    ROOM(fail, s, "ctype", s->chtypes, s->cap_chtypes, s->n_chtypes, CAP_CHTYPES);
    chtype_t *c = &s->chtypes[s->n_chtypes++];
    c->id = id; c->family = family_id; c->blend = blend;
    c->react_gm = react_gm ? 1 : 0; c->default_value = default_value;
    snprintf(c->name, sizeof(c->name), "%s", name ? name : "");
    return id;
}

/* ── fixture types ─────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_fixture_type(dmx_show_t *s, dmx_id_t id, const char *name)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "ftype: id 0 invalid");
    if (find_ft(s, id) >= 0) return fail(s, "ftype: duplicate id");
    ROOM(fail, s, "ftype", s->ftypes, s->cap_ftypes, s->n_ftypes, CAP_FT);
    ft_t *ft = &s->ftypes[s->n_ftypes++];
    ft->id = id;
    snprintf(ft->name, sizeof(ft->name), "%s", name ? name : "");
    return id;
}

int dmx_show_ft_add_channel(dmx_show_t *s, dmx_id_t ft_id, dmx_id_t channel_type_id,
                            int sub_id, int dmx_channel, dmx_res_t res,
                            int invert, int killed_by_swop, float default_value)
{
    if (!s) return -1;
    int fi = find_ft(s, ft_id);
    if (fi < 0) return fail_i(s, "ft_add_channel: unknown fixture type");
    ft_t *ft = &s->ftypes[fi];
    if (find_chtype(s, channel_type_id) < 0) return fail_i(s, "ft_add_channel: unknown ctype");
    if (dmx_channel < 1 || dmx_channel > 512) return fail_i(s, "ft_add_channel: bad dmx channel");
    ROOM(fail_i, s, "ft_add_channel", ft->chans, ft->cap_chans, ft->n_chans, CAP_FT_CH);
    ft_chan_t *c = &ft->chans[ft->n_chans++];
    c->channel_type = channel_type_id; c->sub_id = sub_id;
    c->dmx_channel = dmx_channel; c->res = res;
    c->invert = invert ? 1 : 0; c->killed_by_swop = killed_by_swop ? 1 : 0;
    c->default_value = default_value;
    return 0;
}

/* ── fixtures ──────────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_fixture(dmx_show_t *s, dmx_id_t id, const char *name,
                              dmx_id_t ft_id, int universe, int address)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "fixture: id 0 invalid");
    if (find_ft(s, ft_id) < 0) return fail(s, "fixture: unknown fixture type");
    if (find_fix(s, id) >= 0) return fail(s, "fixture: duplicate id");
    if (universe < 1 || universe > DMX_MAX_UNIVERSES || address < 1 || address > 512)
        return fail(s, "fixture: bad patch (universe 1..DMX_MAX_UNIVERSES, address 1..512)");
    ROOM(fail, s, "fixture", s->fixtures, s->cap_fixtures, s->n_fixtures, CAP_FIXTURES);
    /* In id order, however the records arrive: of fixtures that share an address the last one here drives it, so
       it is the same one after a restart and in the browser's mirror. */
    int at = s->n_fixtures++;
    for (; at > 0 && s->fixtures[at - 1].id > id; at--) s->fixtures[at] = s->fixtures[at - 1];
    fixture_t *f = &s->fixtures[at];
    f->id = id; f->ft_id = ft_id; f->universe = universe; f->address = address;
    snprintf(f->name, sizeof(f->name), "%s", name ? name : "");
    return id;
}

/* ── groups ────────────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_group(dmx_show_t *s, dmx_id_t id, const char *name)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "group: id 0 invalid");
    if (find_group(s, id) >= 0) return fail(s, "group: duplicate id");
    ROOM(fail, s, "group", s->groups, s->cap_groups, s->n_groups, CAP_GROUPS);
    group_t *g = &s->groups[s->n_groups++];
    g->id = id;
    snprintf(g->name, sizeof(g->name), "%s", name ? name : "");
    return id;
}

int dmx_show_group_add_line(dmx_show_t *s, dmx_id_t group_id,
                            int plus, dmx_sel_target_t target,
                            dmx_id_t from, int thru, dmx_id_t to)
{
    if (!s) return -1;
    int gi = find_group(s, group_id);
    if (gi < 0) return fail_i(s, "group_add_line: unknown group");
    group_t *g = &s->groups[gi];
    ROOM(fail_i, s, "group_add_line", g->lines, g->cap_lines, g->n_lines, CAP_GROUP_LINES);
    group_line_t *l = &g->lines[g->n_lines++];
    l->plus = plus ? 1 : 0; l->target = target;
    l->from = from; l->thru = thru ? 1 : 0; l->to = to;
    l->sub_from = l->sub_to = 0; l->every = 1;
    return 0;
}

int dmx_show_group_line_parts(dmx_show_t *s, dmx_id_t group_id, int sub_from, int sub_to, int every)
{
    int gi = s ? find_group(s, group_id) : -1;
    if (gi < 0 || !s->groups[gi].n_lines) return fail_i(s, "group_line_parts: no such line");
    if (sub_from < 0 || sub_to < 0) return fail_i(s, "group_line_parts: parts are 0 or more");
    group_line_t *l = &s->groups[gi].lines[s->groups[gi].n_lines - 1];
    l->sub_from = sub_from; l->sub_to = sub_to; l->every = every > 1 ? every : 1;
    return 0;
}

/* ── presets ───────────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_preset(dmx_show_t *s, dmx_id_t id, const char *name,
                             dmx_preset_scope_t scope)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "preset: id 0 invalid");
    if (find_preset(s, id) >= 0) return fail(s, "preset: duplicate id");
    ROOM(fail, s, "preset", s->presets, s->cap_presets, s->n_presets, CAP_PRESETS);
    preset_t *p = &s->presets[s->n_presets++];
    p->id = id; p->scope = scope;
    snprintf(p->name, sizeof(p->name), "%s", name ? name : "");
    return id;
}

int dmx_show_preset_add_value(dmx_show_t *s, dmx_id_t preset_id,
                              dmx_id_t fixture_id, int sub_id,
                              dmx_id_t channel_type_id, float value)
{
    if (!s) return -1;
    int pi = find_preset(s, preset_id);
    if (pi < 0) return fail_i(s, "preset_add_value: unknown preset");
    preset_t *p = &s->presets[pi];
    int rc = val_set(&p->vals, &p->n_vals, &p->cap_vals, CAP_PRESET_VALS, fixture_id, sub_id, channel_type_id, value);
    return rc ? fail_i(s, rc == -1 ? "preset_add_value: cap reached" : "preset_add_value: out of memory") : 0;
}

/* ── cuelists & cues ───────────────────────────────────────────────── */
dmx_id_t dmx_show_add_cuelist(dmx_show_t *s, dmx_id_t id, const char *name,
                              dmx_cl_mode_t mode, dmx_track_t tracking,
                              float fade_sec, float off_fade_sec)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "cuelist: id 0 invalid");
    if (find_cuelist(s, id) >= 0) return fail(s, "cuelist: duplicate id");
    ROOM(fail, s, "cuelist", s->cuelists, s->cap_cuelists, s->n_cuelists, CAP_CUELISTS);
    cuelist_t *cl = &s->cuelists[s->n_cuelists++];
    cl->id = id; cl->mode = mode; cl->tracking = tracking;
    cl->fade_sec = fade_sec; cl->off_fade_sec = off_fade_sec;
    snprintf(cl->name, sizeof(cl->name), "%s", name ? name : "");
    return id;
}

dmx_id_t dmx_show_cuelist_add_cue(dmx_show_t *s, dmx_id_t cl_id,
                                  float cue_id, const char *name,
                                  float fade_sec, float delay_sec,
                                  float auto_follow_sec)
{
    if (!s) return DMX_ID_NONE;
    int ci = find_cuelist(s, cl_id);
    if (ci < 0) return fail(s, "cuelist_add_cue: unknown cuelist");
    cuelist_t *cl = &s->cuelists[ci];
    ROOM(fail, s, "cuelist_add_cue", cl->cues, cl->cap_cues, cl->n_cues, CAP_CUES_PER_CL);
    cue_t *c = &cl->cues[cl->n_cues++];
    c->cue_id = cue_id; c->fade_sec = fade_sec; c->delay_sec = delay_sec;
    c->auto_follow_sec = auto_follow_sec;
    snprintf(c->name, sizeof(c->name), "%s", name ? name : "");
    for (int i = cl->n_cues - 1; i > 0; i--) {
        if (cl->cues[i].cue_id < cl->cues[i - 1].cue_id) {
            cue_t t = cl->cues[i]; cl->cues[i] = cl->cues[i-1]; cl->cues[i-1] = t;
        } else break;
    }
    return cl_id;
}

int dmx_show_cue_set(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                     dmx_id_t fixture_id, int sub_id,
                     dmx_id_t channel_type_id, float value)
{
    if (!s) return -1;
    int ci = find_cuelist(s, cl_id);
    if (ci < 0) return fail_i(s, "cue_set: unknown cuelist");
    cuelist_t *cl = &s->cuelists[ci];
    int qi = find_cue(cl, cue_id);
    if (qi < 0) return fail_i(s, "cue_set: cue not found");
    cue_t *c = &cl->cues[qi];
    int rc = val_set(&c->entries, &c->n_entries, &c->cap_entries, CAP_CUE_ENTRIES, fixture_id, sub_id, channel_type_id, value);
    return rc ? fail_i(s, rc == -1 ? "cue_set: cap reached" : "cue_set: out of memory") : 0;
}

int dmx_show_cue_add_effect(dmx_show_t *s, dmx_id_t cl_id, float cue_id, dmx_id_t effect_id, float level)
{
    if (!s) return -1;
    int ci = find_cuelist(s, cl_id);
    int qi = ci < 0 ? -1 : find_cue(&s->cuelists[ci], cue_id);
    if (qi < 0) return fail_i(s, "cue_add_effect: unknown cue");
    if (effect_id == DMX_ID_NONE) return fail_i(s, "cue_add_effect: id 0 invalid");
    cue_t *c = &s->cuelists[ci].cues[qi];
    int i = 0;
    while (i < c->n_fx && c->fx[i].effect_id != effect_id) i++;
    if (i == c->n_fx) {
        int rc;
        SHOW_ROOM(rc, c->fx, c->cap_fx, c->n_fx, CAP_EFFECTS);
        if (rc) return fail_i(s, rc == -1 ? "cue_add_effect: cap reached" : "cue_add_effect: out of memory");
        c->n_fx++;
    }
    c->fx[i] = (dmx_cue_effect_t){ effect_id, level };
    return 0;
}

/* ── effects ──────────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_effect(dmx_show_t *s, dmx_id_t id, const char *name,
                             float speed_hz, int tempo, float level)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "effect: id 0 invalid");
    if (find_effect(s, id) >= 0) return fail(s, "effect: duplicate id");
    ROOM(fail, s, "effect", s->effects, s->cap_effects, s->n_effects, CAP_EFFECTS);
    effect_t *e = &s->effects[s->n_effects++];
    e->id = id; e->speed_hz = speed_hz; e->tempo = tempo; e->level = level;
    snprintf(e->name, sizeof(e->name), "%s", name ? name : "");
    return id;
}

int dmx_show_effect_add_row(dmx_show_t *s, dmx_id_t eff_id, const dmx_effect_row_t *row)
{
    if (!s || !row) return -1;
    int ei = find_effect(s, eff_id);
    if (ei < 0) return fail_i(s, "effect_add_row: unknown effect");
    if (find_group(s, row->group_id) < 0) return fail_i(s, "effect_add_row: unknown group");
    effect_t *e = &s->effects[ei];
    ROOM(fail_i, s, "effect_add_row", e->rows, e->cap_rows, e->n_rows, CAP_EFF_ROWS);
    e->rows[e->n_rows++] = *row;
    return 0;
}

int dmx_show_effect_set_pixels(dmx_show_t *s, dmx_id_t eff_id, dmx_id_t red, dmx_id_t green, dmx_id_t blue, float gamma)
{
    int ei = s ? find_effect(s, eff_id) : -1;
    if (ei < 0) return fail_i(s, "effect_set_pixels: unknown effect");
    effect_t *e = &s->effects[ei];
    e->pixel_types[0] = red; e->pixel_types[1] = green; e->pixel_types[2] = blue;
    e->gamma = gamma;
    e->n_areas = 0;
    return 0;
}

int dmx_show_effect_add_area(dmx_show_t *s, dmx_id_t eff_id, int target, dmx_id_t id, int columns, int rows, int reverse)
{
    int ei = s ? find_effect(s, eff_id) : -1;
    if (ei < 0) return fail_i(s, "effect_add_area: unknown effect");
    if (columns < 0 || rows < 0) return fail_i(s, "effect_add_area: columns and rows are 0 or more");
    effect_t *e = &s->effects[ei];
    ROOM(fail_i, s, "effect_add_area", e->areas, e->cap_areas, e->n_areas, CAP_EFF_AREAS);
    e->areas[e->n_areas++] = (pixel_area_t){ target, id, columns, rows, reverse };
    return 0;
}

/* ── programmer (show-side state; applied on next compile) ──────────── */
static int prog_set(dmx_show_t *s, dmx_id_t fix, int sub, dmx_id_t ct, float value)
{
    int rc = val_set(&s->prog, &s->n_prog, &s->cap_prog, CAP_PROG, fix, sub, ct, value);
    return rc ? fail_i(s, rc == -1 ? "prog: cap reached" : "prog: out of memory") : 0;
}

int dmx_show_programmer_set(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                            dmx_id_t channel_type_id, float value,
                            dmx_id_t preset_id)
{
    if (!s) return -1;
    if (preset_id == DMX_ID_NONE) return prog_set(s, fixture_id, sub_id, channel_type_id, value);
    int pi = find_preset(s, preset_id);
    if (pi < 0) return fail_i(s, "prog_set: unknown preset");
    const preset_t *p = &s->presets[pi];
    for (int i = 0; i < p->n_vals; i++) {
        const chan_val_t *v = &p->vals[i];
        if (prog_set(s, v->fixture_id ? v->fixture_id : fixture_id, v->sub_id, v->channel_type, v->value) < 0) return -1;
    }
    return 0;
}

int dmx_show_programmer_has(const dmx_show_t *s, dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id)
{
    int at;
    return s && val_find(s->prog, s->n_prog, fixture_id, sub_id, channel_type_id, &at);
}

int dmx_show_programmer_reserve(dmx_show_t *s, int more)
{
    if (!s || more < 0) return -1;
    int need = s->n_prog + more, rc = 0;
    if (need > CAP_PROG) return fail_i(s, "prog: cap reached");
    while (!rc && s->cap_prog < need) SHOW_ROOM(rc, s->prog, s->cap_prog, s->cap_prog, CAP_PROG);
    return rc ? fail_i(s, "prog: out of memory") : 0;
}

void dmx_show_programmer_clear(dmx_show_t *s)
{ if (s) s->n_prog = 0; }

void dmx_show_programmer_release(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                                 dmx_id_t channel_type_id)
{
    if (s) val_del(s->prog, &s->n_prog, fixture_id, sub_id, channel_type_id);
}

/* ═══════════════════════════════════════════════════════════════════ */
/*  Compile                                                             */
/* ═══════════════════════════════════════════════════════════════════ */

/* Per-attribute table built during compile. Attr i = one fixture-type
   channel slot (fixture × channelType × subfixture). Order = fixtures in
   id order, each fixture's channels in dmxChannel order. */
typedef struct {
    int      blend;
    int      react_gm;
    int      invert;
    dmx_res_t res;
    float    default_value;
    int      universe;        /* 1-based DMX universe         */
    int      wire_slot;       /* byte offset within that universe */
    int      wire_len;        /* bytes consumed (1 or 2)       */
    dmx_id_t channel_type;
    dmx_id_t fixture_id;
    int      sub_id;
} attr_t;

typedef struct {
    dmx_id_t show_id;        /* operator cuelist id            */
    int      show_index;     /* index into src->cuelists       */
    uint32_t cl_id;          /* dmxe cuelist id                */
    dmxe_buf_t to_buf;       /* N-float target buffer          */
    dmxe_buf_t fbuf;         /* N-float "from" snapshot buffer  */
    dmxe_buf_t level_buf;    /* 1-float live level             */
    uint8_t *touched;        /* [N] attrs this cuelist touches   */
    float    fade_sec;       /* default fade (s)                */
    float    off_fade_sec;  /* off fade (s)                    */
    int      current_cue;   /* index into cuelist.cues, -1     */
    float    cue_id;        /* its number: the index moves when cues come and go */
    uint64_t follow_at_us;  /* engine clock for auto-follow; ~0 = none */
} cl_slot_t;

typedef struct {
    dmx_effect_row_t row;   /* as in the show */
    int        n;           /* channels it moves, 0 when its group has none */
    dmxe_buf_t sel;         /* their indices in `out`, then their places in the wave */
    dmxe_buf_t params;      /* DMXE_FX_*, live */
} row_live_t;

/* One area of them: `total` subfixtures share its `cells`, which start at `base`. */
typedef struct { int total, cells, base; } area_live_t;

/* The frames of pixels an effect shows. A frame is turned into levels once, when
   it comes; a tick only mixes them in. Which area a channel is of and its place
   there are compiled; which cell that is follows the areas live (pixels_cut). */
typedef struct {
    int        n;           /* channels it sets, 0 without any */
    int        n_areas;
    int        cells;       /* of a frame, 3 bytes each */
    uint32_t   cut;         /* see dmx_effect_run_t */
    int        seen;        /* a frame has come since the effect started */
    dmxe_buf_t sel;         /* their indices in `out`, then their levels */
    dmxe_buf_t all;         /* how much of them there is, live */
    area_live_t *areas;     /* [n_areas] */
    uint32_t  *place;       /* [n] PLACE() of each */
    int       *src;         /* [n] the byte of a frame that each shows */
    float      gamma;       /* of the table: */
    float     *levels;      /* [256] the level of a byte */
} pixels_live_t;

typedef struct {
    dmx_id_t show_id;
    int      row0;          /* rows[row0 ..], one per row of the show's effect */
    int      n_rows;
    float    level;         /* live, 0 = stopped */
    float    to;            /* where a cue is fading it, else the level */
    double   left_us;       /* of that fade */
    int      taken;         /* a cue set `to`: see dmx_show_effect_taken */
    float    speed;         /* cycles per second */
    double   cycles;        /* run since it started */
    pixels_live_t px;
} eff_live_t;

/* One active group master: a live 1-float scalar (0 = off, 1 = unity)
   scaling the output of every attribute whose fixture is in that group.
   MAX_MASTERS caps how many non-empty groups get a wired master. */
typedef struct {
    dmx_id_t  group_id;
    dmxe_buf_t buf;
} master_t;
#define MAX_MASTERS 32

/* The parts of a show's fixtures (a fixture's subfixtures by number, 0 being the
   whole fixture's own channels; one 0 for a fixture without channels), and which
   of them every group selects, in its order. */
typedef struct {
    int       n_parts;
    uint16_t *fix;          /* [n_parts] the index of its fixture */
    uint8_t  *sub;          /* [n_parts] */
    int      *first;        /* [n_fixtures + 1] where the parts of each fixture start */
    uint16_t *list;         /* the selections, one after another */
    int      *at, *n;       /* [n_groups] where in `list` a group's is, and how long */
} group_sel_t;

struct dmx_show_engine_s {
    const dmx_show_t *src;       /* back-pointer for live goto */
    dmxe_engine_t *eng;
    uint32_t arena_estimate;     /* initial arena sizing (floats) from
                                    compile; capacity > this means the
                                    estimate drifted and the engine grew
                                    (todo/24). Read via
                                    dmx_show_arena_estimate(). */
    int      n_attrs;
    int      attr_hint;          /* find_attr(): the first attr of the fixture found last */
    attr_t  *attrs;
    float   *default_vals;
    int      n_universes;
    int     *universes;
    int     *uni_wire_off;
    dmxe_buf_t base, vals, out, gm, wire;
    dmxe_buf_t prog_cov, prog_val;   /* programmer LTP override (live) */
    master_t *masters;            /* active group masters (live scalars) */
    int       n_masters;
    uint32_t *attr_masks;         /* [n_attrs] bitmask over masters[] */
    cl_slot_t cls[DMXE_MAX_CLISTS];
    int      n_cls;
    row_live_t rows[CAP_EFF_ROWS];
    int      n_rows;
    eff_live_t effs[CAP_EFFECTS];
    float    shown[CAP_EFFECTS]; /* slot_take(): how much of each there was */
    int      n_effs;
    /* Auto-follow events produced by the last dmx_show_tick (drained by
       the server so it can push /cuelists/{id}/current state leaves). */
    dmx_id_t follow_ids[DMXE_MAX_CLISTS];
    float    follow_cues[DMXE_MAX_CLISTS];
    int      n_follow;
    /* compile scratch, sized to the show (never on the stack: a small
       target's task stack is a few KB), freed with the engine */
    group_sel_t groups;           /* what every group selects */
    int     *fix_attrs;           /* [n_fixtures + 1] where the attrs of each fixture start */
    int     *scratch_sel;         /* [n_attrs] an effect row's attrs */
    float   *scratch_place;       /* [n_attrs] and their places in the wave */
    char error[CAP_ERR];
};

/* universe lookup index */
static int uni_index(dmx_show_engine_t *se, int u)
{
    for (int i = 0; i < se->n_universes; i++)
        if (se->universes[i] == u) return i;
    return -1;
}

static int attr_wire_off(dmx_show_engine_t *se, const attr_t *a)
{
    int ui = uni_index(se, a->universe);
    return se->uni_wire_off[ui] + a->wire_slot;
}

/* The attr of a channel, or -1. A fixture's attrs stand together and value
   lists are sorted by fixture, so the search starts at the fixture found last:
   a whole list costs one pass over the attrs, not one per value. */
static int find_attr(dmx_show_engine_t *se, dmx_id_t fix, int sub, dmx_id_t ct)
{
    const attr_t *a = se->attrs;
    int n = se->n_attrs, at = se->attr_hint < n ? se->attr_hint : 0;
    for (int left = n; left > 0;) {
        int first = at;
        dmx_id_t id = a[at].fixture_id;
        for (; at < n && a[at].fixture_id == id; at++, left--)
            if (id == fix && a[at].sub_id == sub && a[at].channel_type == ct) {
                se->attr_hint = first;
                return at;
            }
        if (id == fix) return -1;
        if (at == n) at = 0;
    }
    return -1;
}

/* ── groups → fixtures ──────────────────────────────────────────────── */
/* Whether line l names id: `from`, or every id from `from` thru `to` (either
   way round; the ends need not exist). */
static int line_has(const group_line_t *l, dmx_id_t id)
{
    if (!l->thru) return id == l->from;
    return l->from <= l->to ? id >= l->from && id <= l->to : id >= l->to && id <= l->from;
}

/* The indices of n records by their ids, malloc'd. `ids` is the id of the first, `size` the step to the next. They mostly
   stand by id already. */
static int *by_id(const dmx_id_t *ids, size_t size, int n)
{
#define ID_OF(i) (*(const dmx_id_t *)(const void *)((const char *)ids + (size_t)(i) * size))
    int *out = (int *)malloc((size_t)(n ? n : 1) * sizeof *out);
    for (int i = 0; out && i < n; i++) {
        int at = i;
        for (; at > 0 && ID_OF(out[at - 1]) > ID_OF(i); at--) out[at] = out[at - 1];
        out[at] = i;
    }
    return out;
#undef ID_OF
}

static void groups_free(group_sel_t *sel)
{
    free(sel->fix); free(sel->sub); free(sel->first); free(sel->list); free(sel->at); free(sel->n);
    memset(sel, 0, sizeof *sel);
}

/* The parts of all fixtures, in patch order. */
static int parts_list(const dmx_show_t *s, group_sel_t *sel)
{
    int most = 0;
    for (int fi = 0; fi < s->n_fixtures; fi++) {
        int ft = find_ft(s, s->fixtures[fi].ft_id);
        most += ft >= 0 && s->ftypes[ft].n_chans ? s->ftypes[ft].n_chans : 1;
    }
    if (most > 65535) return -1;
    sel->fix = (uint16_t *)malloc((size_t)(most ? most : 1) * sizeof *sel->fix);
    sel->sub = (uint8_t *)malloc((size_t)(most ? most : 1));
    sel->first = (int *)malloc(((size_t)s->n_fixtures + 1) * sizeof *sel->first);
    if (!sel->fix || !sel->sub || !sel->first) return -1;
    for (int fi = 0; fi < s->n_fixtures; fi++) {
        int ft = find_ft(s, s->fixtures[fi].ft_id), n = ft < 0 ? 0 : s->ftypes[ft].n_chans;
        uint8_t has[256] = { 0 };
        for (int c = 0; c < n; c++) has[s->ftypes[ft].chans[c].sub_id & 255] = 1;
        if (!n) has[0] = 1;
        sel->first[fi] = sel->n_parts;
        for (int sub = 0; sub < 256; sub++) {
            if (!has[sub]) continue;
            sel->fix[sel->n_parts] = (uint16_t)fi;
            sel->sub[sel->n_parts++] = (uint8_t)sub;
        }
    }
    sel->first[s->n_fixtures] = sel->n_parts;
    return 0;
}

/* A line being applied to a selection: it goes over the parts it names. */
typedef struct {
    const group_sel_t  *sel;
    const group_line_t *l;
    uint16_t *list;         /* the selection, n long; `in` says which parts are there */
    uint8_t  *in;
    int       n;
    int       fix, nth, part;   /* the fixture it is at, how many before it, how many parts of it before this one */
} line_walk_t;

/* The next part that the line names. Every nth counts the parts of each fixture where the line names parts, else fixtures. */
static void line_part(line_walk_t *w, int p)
{
    const group_line_t *l = w->l;
    if (l->sub_from) {
        int to = l->sub_to ? l->sub_to : l->sub_from, sub = w->sel->sub[p];
        if (sub < (l->sub_from < to ? l->sub_from : to) || sub > (l->sub_from < to ? to : l->sub_from)) return;
    }
    if (w->sel->fix[p] != w->fix) { w->fix = w->sel->fix[p]; w->nth++; w->part = 0; }
    int k = l->sub_from ? w->part++ : w->nth;
    if (l->every > 1 && k % l->every) return;
    if (l->plus && !w->in[p]) w->list[w->n++] = (uint16_t)p;
    w->in[p] = l->plus ? 1 : 0;
}

/* The parts that every group selects, in its order, or -1 (no memory). Lines
   apply in order, a range by id from its first end to its other one, the same
   for parts; a part stands where it was added first. A group line adds or
   removes what the groups it names select. Groups named by others are resolved
   first, pass by pass (no recursion: a small target's stack is a few KB); a
   group that leads back to itself adds nothing there. */
static int groups_resolve(const dmx_show_t *s, group_sel_t *sel)
{
    const int F = s->n_fixtures, G = s->n_groups;
    memset(sel, 0, sizeof *sel);
    if (parts_list(s, sel) < 0) { groups_free(sel); return -1; }
    const size_t P = sel->n_parts ? (size_t)sel->n_parts : 1;
    int total = 0;
    sel->at = (int *)calloc((size_t)G + 1, sizeof *sel->at);
    sel->n = (int *)calloc((size_t)G + 1, sizeof *sel->n);
    uint16_t *list = (uint16_t *)malloc(P * sizeof *list);
    uint8_t *done = (uint8_t *)calloc((size_t)G + 1, 1), *in = (uint8_t *)malloc(P);
    int *fixtures = by_id(F ? &s->fixtures->id : NULL, sizeof *s->fixtures, F), *groups = by_id(G ? &s->groups->id : NULL, sizeof *s->groups, G);
    int ok = sel->at && sel->n && list && done && in && fixtures && groups;
    for (int left = ok ? G : 0, cycle = 0; left && ok;) {
        int before = left;
        for (int gi = 0; gi < G && ok; gi++) {
            const group_t *g = &s->groups[gi];
            int wait = done[gi];
            for (int li = 0; li < g->n_lines && !wait && !cycle; li++)
                for (int k = 0; k < G && !wait && g->lines[li].target != DMX_SEL_FIXTURE; k++)
                    wait = k != gi && !done[k] && line_has(&g->lines[li], s->groups[k].id);
            if (wait) continue;
            line_walk_t w = { .sel = sel, .list = list, .in = in };
            memset(in, 0, P);
            for (int li = 0; li < g->n_lines; li++) {
                const group_line_t *l = w.l = &g->lines[li];
                const int fixed = l->target == DMX_SEL_FIXTURE, of = fixed ? F : G, down = l->thru && l->from > l->to;
                w.fix = w.nth = -1;
                for (int j = 0; j < of; j++) {
                    const int i = (fixed ? fixtures : groups)[down ? of - 1 - j : j];
                    if (!line_has(l, fixed ? s->fixtures[i].id : s->groups[i].id)) continue;
                    if (!fixed) {
                        for (int k = 0; i != gi && done[i] && k < sel->n[i]; k++) line_part(&w, sel->list[sel->at[i] + k]);
                        continue;
                    }
                    const int a = sel->first[i], b = sel->first[i + 1], back = l->sub_to && l->sub_to < l->sub_from;
                    for (int k = 0; k < b - a; k++) line_part(&w, back ? b - 1 - k : a + k);
                }
                if (l->plus) continue;
                int n = 0;
                for (int k = 0; k < w.n; k++) if (in[list[k]]) list[n++] = list[k];
                w.n = n;
            }
            if (w.n) {
                uint16_t *all = (uint16_t *)realloc(sel->list, (size_t)(total + w.n) * sizeof *all);
                if (!all) { ok = 0; break; }
                sel->list = all;
                memcpy(all + total, list, (size_t)w.n * sizeof *all);
            }
            sel->at[gi] = total;
            sel->n[gi] = w.n;
            total += w.n;
            done[gi] = 1;
            left--;
        }
        cycle = left == before;   /* what is left only waits for itself */
    }
    free(list);
    free(done);
    free(in);
    free(fixtures);
    free(groups);
    if (!ok) groups_free(sel);
    return ok ? 0 : -1;
}

/* Parts [from, to) of a selection that are of one fixture: `to` for the ones from `from` on. `list` NULL: all parts in order. */
#define PART(list, k) ((list) ? (int)(list)[k] : (k))
static int fixture_run(const group_sel_t *sel, const uint16_t *list, int from, int count)
{
    int to = from + 1;
    while (to < count && sel->fix[PART(list, to)] == sel->fix[PART(list, from)]) to++;
    return to;
}

/* The attrs an effect row moves, in out (room for se->n_attrs): every part of
   the group that has the channel type, in the group's order (the cells of an
   LED bar; a part counts once). */
static int resolve_group_attrs(const dmx_show_t *s, const dmx_show_engine_t *se,
                               dmx_id_t group_id, dmx_id_t channel_type, int *out)
{
    int gi = find_group(s, group_id), n = 0;
    if (gi < 0) return 0;
    const group_sel_t *sel = &se->groups;
    const uint16_t *list = sel->list + sel->at[gi];
    for (int k = 0, end; k < sel->n[gi]; k = end) {
        const int fi = sel->fix[list[k]];
        int16_t of[256];                  /* its attr of each part */
        memset(of, -1, sizeof of);
        end = fixture_run(sel, list, k, sel->n[gi]);
        for (int ai = se->fix_attrs[fi + 1] - 1; ai >= se->fix_attrs[fi]; ai--)
            if (se->attrs[ai].channel_type == channel_type) of[se->attrs[ai].sub_id & 255] = (int16_t)ai;
        for (int j = k; j < end; j++) if (of[sel->sub[list[j]]] >= 0) out[n++] = of[sel->sub[list[j]]];
    }
    return n;
}

/* An area and a place in it, in one number: there are at most CAP_EFF_AREAS of the one and CAP_CHANNELS of the other. */
#define PLACE(area, nth)  ((uint32_t)(area) << 16 | (uint32_t)(nth))
#define PLACE_AREA(p)     ((int)((p) >> 16))
#define PLACE_NTH(p)      ((int)((p) & 0xffff))
#define PLACE_NONE        0xffffffffu

/* The color of a frame that an attr shows: 0 red, 1 green, 2 blue, or -1. */
static int pixel_color(const effect_t *eff, const attr_t *a)
{
    for (int c = 2; c >= 0; c--) if (eff->pixel_types[c] && a->channel_type == eff->pixel_types[c]) return c;
    return -1;
}

/* Which attr shows which place of which area of an effect, in place: per attr
   (room for se->n_attrs) one, or PLACE_NONE. The places of an area are the parts
   of its fixture by number, or of its group in the group's order, that have a
   color channel; part 0 is left out where others of its fixture have one (it is
   then the whole fixture's). A part named again shows the last area. `areas`
   gets their totals (or is NULL). Returns how many attrs are set. */
static int resolve_pixels(const dmx_show_t *s, const dmx_show_engine_t *se, const effect_t *eff, uint32_t *place, area_live_t *areas)
{
    const attr_t *a = se->attrs;
    const group_sel_t *sel = &se->groups;
    int n = 0, hint = 0;
    for (int i = 0; i < se->n_attrs; i++) place[i] = PLACE_NONE;
    for (int k = 0; k < eff->n_areas; k++) {
        const pixel_area_t *area = &eff->areas[k];
        const uint16_t *list = NULL;
        int from = 0, to = 0, nth = 0;
        if (area->target == DMX_SEL_GROUP) {
            int gi = find_group(s, area->id);
            if (gi >= 0 && sel->n[gi]) { list = sel->list + sel->at[gi]; to = sel->n[gi]; }
        } else if (s->n_fixtures) {
            /* areas mostly follow the patch: look on from the fixture found last */
            int left = s->n_fixtures;
            for (; left > 0 && s->fixtures[hint].id != area->id; left--) hint = hint + 1 < s->n_fixtures ? hint + 1 : 0;
            if (left > 0) { from = sel->first[hint]; to = sel->first[hint + 1]; }
        }
        for (int j = from, end; j < to; j = end) {
            const int fi = sel->fix[PART(list, j)], first = se->fix_attrs[fi], last = se->fix_attrs[fi + 1];
            uint8_t has[256] = { 0 };
            int16_t at[256];                  /* the place of each part */
            int above = 0;
            memset(at, -1, sizeof at);
            end = fixture_run(sel, list, j, to);
            for (int i = first; i < last; i++)
                if (pixel_color(eff, &a[i]) >= 0) { has[a[i].sub_id & 255] = 1; above |= a[i].sub_id & 255; }
            if (above) has[0] = 0;
            for (; j < end; j++) if (has[sel->sub[PART(list, j)]]) at[sel->sub[PART(list, j)]] = (int16_t)nth++;
            for (int i = first; i < last; i++) {
                if (at[a[i].sub_id & 255] < 0 || pixel_color(eff, &a[i]) < 0) continue;
                n += place[i] == PLACE_NONE;
                place[i] = PLACE(k, at[a[i].sub_id & 255]);
            }
        }
        if (areas) areas[k].total = nth;
    }
    return n;
}

/* The cells that an area has at least: one column or row where they are 0. */
static int area_least(const pixel_area_t *a) { return (a->columns ? a->columns : 1) * (a->rows ? a->rows : 1); }

/* The cells of the areas as they are now, and the one that every channel shows.
   An area with 0 columns or rows has a cell for each of its subfixtures, as far
   as a frame has room beside the other areas. */
static void pixels_cut(pixels_live_t *px, const effect_t *eff)
{
    if (px->n_areas != eff->n_areas) return;      /* other areas: a compile is on its way */
    px->cells = 0;
    px->cut = 0;
    int spare = DMX_PIXELS_MAX;
    for (int k = 0; k < px->n_areas; k++) spare -= area_least(&eff->areas[k]);
    for (int k = 0; k < px->n_areas; k++) {
        const pixel_area_t *area = &eff->areas[k];
        area_live_t *al = &px->areas[k];
        al->base = px->cells;
        al->cells = area_least(area);
        if (!area->columns || !area->rows) {
            int by = al->cells, more = (al->total + by - 1) / by - 1, room = spare / by;    /* times the side that is given */
            if (more > room) more = room;
            if (more > 0) { al->cells += by * more; spare -= by * more; }
            px->cut = (px->cut ^ (uint32_t)al->cells) * 16777619u + (uint32_t)k + 1u;
        }
        px->cells += al->cells;
    }
    for (int i = 0; i < px->n; i++) {
        int k = PLACE_AREA(px->place[i]), cell = PLACE_NTH(px->place[i]);
        const pixel_area_t *area = &eff->areas[k];
        const area_live_t *al = &px->areas[k];
        if ((area->columns && area->rows) || al->cells < al->total)
            cell = (int)((2 * cell + 1) * (int64_t)al->cells / (2 * al->total));
        if (area->reverse) cell = al->cells - 1 - cell;
        px->src[i] = 3 * (al->base + cell) + px->src[i] % 3;
    }
}

/* Element i of n in blocks of `block` and `wings` mirrored parts: its place in
   its part, 0..1. The longest part has the whole range. */
static float wave_place(int i, int n, int block, int wings)
{
    if (block < 1) block = 1;
    int m = (n + block - 1) / block;
    i /= block;
    if (wings > m) wings = m;
    if (wings < 1) wings = 1;
    int w = ((i + 1) * wings - 1) / m;
    int from = w * m / wings, to = (w + 1) * m / wings;
    return (float)(w & 1 ? to - 1 - i : i - from) / (float)((m + wings - 1) / wings);
}

/* The places in the wave of the k attrs `sel` that row r of eff moves
   (resolve_group_attrs). The wave counts every part that a row of the effect
   moves in r's group, so rows for different channels run together. */
static void row_places(const dmx_show_t *s, const dmx_show_engine_t *se, const effect_t *eff,
                       const dmx_effect_row_t *r, const int *sel, int k, float *place)
{
    const int gi = find_group(s, r->group_id);
    const group_sel_t *g = &se->groups;
    const uint16_t *list = g->list + g->at[gi];
    int n = 0, at = 0;
    for (int f = 0, end; f < g->n[gi]; f = end) {
        const int fi = g->fix[list[f]];
        uint8_t has[256] = { 0 };
        end = fixture_run(g, list, f, g->n[gi]);
        for (int ai = se->fix_attrs[fi]; ai < se->fix_attrs[fi + 1]; ai++) {
            const attr_t *a = &se->attrs[ai];
            for (int ri = 0; ri < eff->n_rows && !has[a->sub_id & 255]; ri++)
                if (eff->rows[ri].group_id == r->group_id && eff->rows[ri].channel_type == a->channel_type)
                    has[a->sub_id & 255] = 1;
        }
        for (int j = f; j < end; j++) {
            const int sub = g->sub[list[j]];
            if (!has[sub]) continue;
            if (at < k && se->attrs[sel[at]].fixture_id == s->fixtures[fi].id && (se->attrs[sel[at]].sub_id & 255) == sub)
                place[at++] = (float)n;
            n++;
        }
    }
    for (int j = 0; j < k; j++) place[j] = wave_place((int)place[j], n, r->buddying, r->wings);
}

/* Public group resolver, the compiler's own (groups_resolve). The operator
   console calls this via the wasm mirror instead of re-deriving selection
   rules in JS. */
int dmx_show_group_parts(const dmx_show_t *s, dmx_id_t group_id, dmx_id_t *out, int cap)
{
    int gi = s && out ? find_group(s, group_id) : -1, n = 0;
    group_sel_t sel;
    if (gi < 0 || groups_resolve(s, &sel) < 0) return 0;
    for (; n < sel.n[gi] && n < cap; n++) {
        int p = sel.list[sel.at[gi] + n];
        out[2 * n] = s->fixtures[sel.fix[p]].id;
        out[2 * n + 1] = sel.sub[p];
    }
    groups_free(&sel);
    return n;
}

/* mark attrs touched by any cue of this cuelist (union of cue entries). */
static void load_union_attrs(dmx_show_t *s, dmx_show_engine_t *se,
                             cuelist_t *cl, uint8_t *touched)
{
    (void)s;
    for (int qi = 0; qi < cl->n_cues; qi++)
        for (int ei = 0; ei < cl->cues[qi].n_entries; ei++) {
            const chan_val_t *e = &cl->cues[qi].entries[ei];
            int ai = find_attr(se, e->fixture_id, e->sub_id, e->channel_type);
            if (ai >= 0) touched[ai] = 1;
        }
}

/* fill a target buffer with the cue's values (transparent → default). */
static void fill_to_buf(dmx_show_engine_t *se, cue_t *c,
                        const uint8_t *touched, float *to_buf)
{
    for (int i = 0; i < se->n_attrs; i++)
        if (touched[i]) to_buf[i] = se->default_vals[i];
    for (int ei = 0; c && ei < c->n_entries; ei++) {
        const chan_val_t *e = &c->entries[ei];
        int ai = e->value >= 0.0f ? find_attr(se, e->fixture_id, e->sub_id, e->channel_type) : -1;
        if (ai >= 0 && touched[ai]) to_buf[ai] = e->value;
    }
}

/* ── effects while they run ─────────────────────────────────────────── */
/* Cycles per second: a cycle per beat of the tempo, the value it follows, or its own. */
static float effect_speed(const dmx_show_t *s, const effect_t *e)
{
    if (e->tempo) return s->bpm * (1.0f / 60.0f);
    for (int i = 0; i < s->n_follows; i++)
        if (s->follows[i].effect_id == e->id && s->follows[i].field == FOLLOW_SPEED) return s->follows[i].value;
    return e->speed_hz;
}

/* Where a row is in its cycle. */
static void row_seek(dmx_show_engine_t *se, const eff_live_t *el, const row_live_t *rl)
{
    if (!rl->n) return;
    double x = el->cycles * rl->row.rate;
    if (rl->row.direction == DMX_EFF_BACKWARD) x = -x;
    else if (rl->row.direction == DMX_EFF_BOUNCE) {
        x = 1.0 - fabs(2.0 * (x - floor(x)) - 1.0);
        if (x > 0.999999) x = 0.999999;   /* the end of the curve, not its start again */
    }
    x += rl->row.phase;
    double turn = floor(x);
    float *p = dmxe_buf_ptr(se->eng, rl->params);
    p[DMXE_FX_PHASE] = (float)(x - turn);
    p[DMXE_FX_TURN] = (float)(turn - 65536.0 * floor(turn / 65536.0));   /* exact in a float */
}

static const cue_t *slot_cue(const dmx_show_engine_t *se, const cl_slot_t *slot)
{
    const cuelist_t *cl = &se->src->cuelists[slot->show_index];
    return slot->current_cue >= 0 && slot->current_cue < cl->n_cues ? &cl->cues[slot->current_cue] : NULL;
}

static const dmx_cue_effect_t *fx_of(const dmx_cue_effect_t *fx, int n, dmx_id_t eff_id)
{
    for (int i = 0; i < n; i++) if (fx[i].effect_id == eff_id) return &fx[i];
    return NULL;
}

/* What the current cues want of an effect, the highest where several name it: its level and the level of
   their cuelists. 0 when none names it. */
static int cues_want(const dmx_show_engine_t *se, dmx_id_t eff_id, float *level, float *master)
{
    int n = 0;
    *level = *master = 0.0f;
    for (int i = 0; i < se->n_cls; i++) {
        const cue_t *c = slot_cue(se, &se->cls[i]);
        const dmx_cue_effect_t *fx = c ? fx_of(c->fx, c->n_fx, eff_id) : NULL;
        if (!fx) continue;
        float m = dmxe_buf_read(se->eng, se->cls[i].level_buf)[0];
        if (fx->level > *level) *level = fx->level;
        if (m > *master) *master = m;
        n++;
    }
    return n;
}

static float effect_master(const dmx_show_engine_t *se, dmx_id_t eff_id)
{ float l, m; return cues_want(se, eff_id, &l, &m) ? m : 1.0f; }

static int effect_running(const eff_live_t *el) { return el->level > 0.0f || el->left_us > 0.0; }

/* What a row does with its channels (dmx_eff_mode_t), times how much of the effect there is. */
static void row_apply(dmx_show_engine_t *se, const eff_live_t *el, const row_live_t *rl, float all)
{
    if (!rl->n) return;
    const dmx_effect_row_t *r = &rl->row;
    float *p = dmxe_buf_ptr(se->eng, rl->params);
    float by = r->size * all;
    float mul = 1.0f, mul_c = 0.0f, add = 0.0f, add_c = 0.0f;
    switch (r->mode) {
    case DMX_EFF_RELATIVE:  add_c = by; add = -r->origin * by; break;
    case DMX_EFF_ABSOLUTE:  mul = 1.0f - all; add_c = by; add = r->origin * (all - by); break;
    case DMX_EFF_ATTRACTED: mul = 1.0f - by; add_c = by; break;
    case DMX_EFF_SCALE:     mul = 1.0f - by; mul_c = by; break;
    }
    p[DMXE_FX_MUL] = mul; p[DMXE_FX_MUL_C] = mul_c;
    p[DMXE_FX_ADD] = add; p[DMXE_FX_ADD_C] = add_c;
    p[DMXE_FX_SPREAD] = r->offset;
    p[DMXE_FX_SWING] = r->swing > 0.0f ? (r->swing < 0.95f ? r->swing : 0.95f) : 0.0f;
    p[DMXE_FX_WIDTH] = r->width;
    p[DMXE_FX_SEED] = r->seed;
    row_seek(se, el, rl);
}

static void effect_apply(dmx_show_engine_t *se, const eff_live_t *el)
{
    float all = el->level * effect_master(se, el->show_id);
    if (el->px.n) dmxe_buf_fill(se->eng, el->px.all, el->px.seen ? all : 0.0f, 1);
    for (int r = 0; r < el->n_rows; r++) row_apply(se, el, &se->rows[el->row0 + r], all);
}

/* Take an effect to a level in `fade_us`. One that did not run starts from its beginning. */
static void effect_fade(dmx_show_engine_t *se, eff_live_t *el, float to, double fade_us)
{
    if (!effect_running(el) && to > 0.0f) { el->cycles = 0.0; el->px.seen = 0; }
    el->to = to;
    el->left_us = el->level == to ? 0.0 : fade_us;
    if (el->left_us <= 0.0) { el->level = to; el->left_us = 0.0; }
    effect_apply(se, el);
}

/* Whether a row changes the level there is, after the programmer. */
static int row_on_top(const dmx_effect_row_t *r)
{ return r->mode == DMX_EFF_RELATIVE || r->mode == DMX_EFF_SCALE; }

/* What all effects do before (on_top 0) or after the programmer. The pixels of
   an effect come before its rows. */
static void emit_effects(dmx_show_engine_t *se, int on_top)
{
    for (int ei = 0; ei < se->n_effs; ei++) {
        const eff_live_t *el = &se->effs[ei];
        if (el->px.n && !on_top) dmxe_node_mix(se->eng, se->out, el->px.sel, (uint32_t)el->px.n, el->px.all);
        for (int i = el->row0; i < el->row0 + el->n_rows; i++) {
            const row_live_t *rl = &se->rows[i];
            if (rl->n && row_on_top(&rl->row) == on_top)
                dmxe_node_effect(se->eng, se->out, rl->sel, (uint32_t)rl->n, rl->row.curve_id, rl->params);
        }
    }
}

/* The table of the levels of a byte, for `gamma`. */
static void pixel_levels(pixels_live_t *px, float gamma)
{
    if (px->gamma == gamma) return;
    px->gamma = gamma;
    for (int i = 0; i < 256; i++) px->levels[i] = powf((float)i / 255.0f, gamma);
}

/* ── the compile pass ─────────────────────────────────────────────── */
dmx_show_engine_t *dmx_show_compile(const dmx_show_t *s_in)
{
    dmx_show_t *s = (dmx_show_t *)s_in;   /* logically read-only */
    if (!s) return NULL;

    dmx_show_engine_t *se = (dmx_show_engine_t *)calloc(1, sizeof(*se));
    if (!se) { set_err(s, "compile: oom"); return NULL; }
    se->src = s_in;

    /* ── pass 1: attribute table (exactly the patched channels) ──── */
    int max_attrs = 0;
    for (int fi = 0; fi < s->n_fixtures; fi++) {
        int ft_i = find_ft(s, s->fixtures[fi].ft_id);
        if (ft_i >= 0) max_attrs += s->ftypes[ft_i].n_chans;
    }
    se->attrs = (attr_t *)calloc((size_t)(max_attrs ? max_attrs : 1), sizeof(attr_t));
    se->default_vals = (float *)calloc((size_t)(max_attrs ? max_attrs : 1), sizeof(float));
    int grouped = groups_resolve(s, &se->groups) == 0;
    se->fix_attrs = (int *)calloc((size_t)s->n_fixtures + 1, sizeof(int));
    se->scratch_sel = (int *)malloc((size_t)(max_attrs ? max_attrs : 1) * sizeof(int));
    se->scratch_place = (float *)malloc((size_t)(max_attrs ? max_attrs : 1) * sizeof(float));
    if (!se->attrs || !se->default_vals || !grouped || !se->fix_attrs || !se->scratch_sel || !se->scratch_place) {
        dmx_show_engine_destroy(se);
        set_err(s, "compile: oom"); return NULL;
    }
    for (int fi = 0; fi < s->n_fixtures; fi++) {
        fixture_t *fx = &s->fixtures[fi];
        int ft_i = find_ft(s, fx->ft_id);
        se->fix_attrs[fi] = se->n_attrs;
        if (ft_i < 0) continue;
        ft_t *ft = &s->ftypes[ft_i];
        for (int ci = 0; ci < ft->n_chans && se->n_attrs < max_attrs; ci++) {
            ft_chan_t *ch = &ft->chans[ci];
            int ct_i = find_chtype(s, ch->channel_type);
            if (ct_i < 0) continue;
            chtype_t *ct = &s->chtypes[ct_i];
            int base_slot = (fx->address - 1) + (ch->dmx_channel - 1);
            int uni  = fx->universe + (base_slot / 512);
            int slot = base_slot % 512;
            int idx = se->n_attrs++;
            attr_t *a  = &se->attrs[idx];
            a->blend = ct->blend; a->react_gm = ct->react_gm;
            a->invert = ch->invert; a->res = ch->res;
            a->default_value = (ch->default_value != 0.0f) ? ch->default_value : ct->default_value;
            a->universe = uni; a->wire_slot = slot;
            a->wire_len = (ch->res == DMX_RES_16BIT) ? 2 : 1;
            a->channel_type = ch->channel_type; a->fixture_id = fx->id; a->sub_id = ch->sub_id;
            se->default_vals[idx] = a->default_value;
        }
    }
    se->fix_attrs[s->n_fixtures] = se->n_attrs;
    if (se->n_attrs == 0) {
        dmx_show_engine_destroy(se);
        set_err(s, "compile: no patched fixtures"); return NULL;
    }
    int N = se->n_attrs;

    /* ── pass 2: universes ──────────────────────────────────────── */
    /* an attr spills at most one universe past its fixture's: 2 × the patch range */
    int uni_tbl[2 * DMX_MAX_UNIVERSES + 2]; int n_uni = 0;
    for (int i = 0; i < N; i++) {
        int u = se->attrs[i].universe, ok = 0;
        for (int k = 0; k < n_uni; k++) if (uni_tbl[k] == u) { ok = 1; break; }
        if (!ok && n_uni < (int)(sizeof(uni_tbl)/sizeof(int))) uni_tbl[n_uni++] = u;
    }
    for (int i = 1; i < n_uni; i++)
        for (int k = i; k > 0 && uni_tbl[k] < uni_tbl[k-1]; k--) {
            int t = uni_tbl[k]; uni_tbl[k]=uni_tbl[k-1]; uni_tbl[k-1]=t; }
    se->n_universes = n_uni;
    se->universes    = (int *)malloc(sizeof(int) * (n_uni ? n_uni : 1));
    se->uni_wire_off = (int *)malloc(sizeof(int) * (n_uni ? n_uni : 1));
    for (int i = 0; i < n_uni; i++) { se->universes[i] = uni_tbl[i]; se->uni_wire_off[i] = i * 512; }
    int total_wire = n_uni * 512;

    /* ── pass 3: engine + static buffers ───────────────────────────
       Arena estimate = upper bound over every dmxe_buf_alloc the passes
       below issue. SHOW_PAD rounds up to DMXE_BUF_ALIGN like the
       engine's allocator. Terms:
         headroom        scratch / future growth                     4096
         static          base+vals+out (3·pad N), gm, wire
         group masters   ≤ MAX_MASTERS padded scalars
         cuelists        to+fbuf+level always; +clbuf+sc exactly when
                         the list touches any attr (counted below)
         programmer      cov+val (2·pad N)
         effect rows     params + sel (2·k_row)
         effect pixels   level + sel (2·channels)
         inverted attrs  one padded imm block per pass-7 mad
       The engine grows geometrically when an alloc passes capacity
       (todo/24), so a drifted estimate degrades to a realloc instead of
       a crash — but keep it exact: test_show asserts compiled usage
       still fits without growth. */
#define SHOW_PAD(x) (((uint32_t)(x) + (DMXE_BUF_ALIGN - 1u)) & ~(DMXE_BUF_ALIGN - 1u))
    uint32_t pad_N = SHOW_PAD((uint32_t)N);
    uint32_t est = 4096u
                 + 3u * pad_N + SHOW_PAD(1)
                 + SHOW_PAD((uint32_t)total_wire)
                 + 2u * pad_N   /* programmer cov+val */
                 + (uint32_t)(s->n_groups < MAX_MASTERS ? s->n_groups : MAX_MASTERS) * SHOW_PAD(1);
    {
        int cl_cap = s->n_cuelists;
        if (cl_cap > (int)PROG_CL_ID) cl_cap = (int)PROG_CL_ID;
        uint8_t *et = (uint8_t *)calloc((size_t)(N > 0 ? N : 1), 1);
        for (int ci = 0; et && ci < cl_cap; ci++) {
            memset(et, 0, (size_t)N);
            load_union_attrs(s, se, &s->cuelists[ci], et);
            int any = 0;
            for (int i = 0; i < N; i++) if (et[i]) { any = 1; break; }
            est += 2u * pad_N + SHOW_PAD(1) + (any ? 2u * pad_N : 0u);
        }
        free(et);
    }
    {
        int *sel = se->scratch_sel;
        for (int ei = 0; ei < s->n_effects; ei++) {
            int px = s->effects[ei].n_areas ? resolve_pixels(s, se, &s->effects[ei], (uint32_t *)sel, NULL) : 0;
            if (px) est += SHOW_PAD(1) + SHOW_PAD(2u * (uint32_t)px);
            for (int ri = 0; ri < s->effects[ei].n_rows; ri++) {
                int k = resolve_group_attrs(s, se,
                                            s->effects[ei].rows[ri].group_id,
                                            s->effects[ei].rows[ri].channel_type, sel);
                if (k > 0)
                    est += SHOW_PAD(DMXE_FX_PARAMS) + SHOW_PAD(2u * (uint32_t)k);
            }
        }
    }
    for (int i = 0; i < N; i++)          /* inverted attr → pass-7 mad imm */
        if (se->attrs[i].invert) est += SHOW_PAD(2);

    se->arena_estimate = est;
    dmxe_engine_t *e = dmxe_engine_create(est, 8192);
    if (!e) {
        dmx_show_engine_destroy(se);
        set_err(s, "compile: engine create failed"); return NULL;
    }
    se->eng = e;
    se->base = dmxe_buf_alloc(e, (uint32_t)N);
    se->vals = dmxe_buf_alloc(e, (uint32_t)N);
    se->out  = dmxe_buf_alloc(e, (uint32_t)N);
    se->gm   = dmxe_buf_alloc(e, 1);
    se->wire = dmxe_buf_alloc(e, (uint32_t)total_wire);
    if (se->base==DMXE_INVALID_BUF || se->vals==DMXE_INVALID_BUF ||
        se->out ==DMXE_INVALID_BUF || se->gm  ==DMXE_INVALID_BUF ||
        se->wire==DMXE_INVALID_BUF) {
        snprintf(se->error, sizeof(se->error), "compile: arena exhausted (%u)", est);
        set_err(s, se->error);
        dmx_show_engine_destroy(se); return NULL;
    }
    dmxe_buf_write(e, se->base, se->default_vals, (uint32_t)N);
    dmxe_buf_fill(e, se->gm, 1.0f, 1);
    dmxe_buf_fill(e, se->wire, 0.0f, (uint32_t)total_wire);
    dmxe_node_copy(e, se->vals, se->base, (uint32_t)N);   /* vals = base each tick */

/* Clean compile failure: every dmxe_buf_alloc result below MUST be
   checked — an absent handle used to flow into writes as a wild write
   (todo/24). The engine's bad_span now rejects absent handles too, so
   this macro is the graceful first line of defense. */
#define COMPILE_FAIL(msg) do {                                          \
        snprintf(se->error, sizeof(se->error), "%s", (msg));            \
        set_err(s, se->error);                                          \
        dmx_show_engine_destroy(se); return NULL;                       \
    } while (0)

    /* ── pass 3b: group masters (live per-group faders) ────────────
       Each non-empty group gets a 1-float scalar master; every attr whose
       part is in the group is scaled by it (product over all its
       groups), applied just before the grand master / quantize (pass 7). */
    se->attr_masks = (uint32_t *)calloc((size_t)N, sizeof(uint32_t));
    se->masters = (master_t *)calloc((size_t)(s->n_groups ? s->n_groups : 1),
                                     sizeof(master_t));
    for (int gi = 0; gi < s->n_groups && se->n_masters < MAX_MASTERS; gi++) {
        group_t *g = &s->groups[gi];
        if (!se->groups.n[gi]) continue;
        dmxe_buf_t mb = dmxe_buf_alloc(e, 1);
        if (mb == DMXE_INVALID_BUF)
            COMPILE_FAIL("compile: arena exhausted (group master)");
        dmxe_buf_fill(e, mb, 1.0f, 1);
        int mi = se->n_masters++;
        se->masters[mi].group_id = g->id;
        se->masters[mi].buf = mb;
        const group_sel_t *sel = &se->groups;
        const uint16_t *list = sel->list + sel->at[gi];
        for (int k = 0, end; k < sel->n[gi]; k = end) {
            const int fi = sel->fix[list[k]];
            uint8_t has[256] = { 0 };
            end = fixture_run(sel, list, k, sel->n[gi]);
            for (int j = k; j < end; j++) has[sel->sub[list[j]]] = 1;
            for (int i = se->fix_attrs[fi]; i < se->fix_attrs[fi + 1]; i++)
                if (has[se->attrs[i].sub_id & 255]) se->attr_masks[i] |= (uint32_t)(1u << mi);
        }
    }

    /* ── pass 4: cuelists (priority = declaration order) ────────── */
    int cl_count = 0;
    for (int ci = 0; ci < s->n_cuelists && cl_count < (int)PROG_CL_ID; ci++) {
        cuelist_t *cl = &s->cuelists[ci];
        uint32_t cl_id = (uint32_t)cl_count;
        uint8_t *touched = (uint8_t *)calloc((size_t)N, 1);
        load_union_attrs(s, se, cl, touched);
        int any = 0;
        for (int i = 0; i < N; i++) if (touched[i]) { any = 1; break; }

        cl_slot_t *slot = &se->cls[se->n_cls++];
        slot->show_id = cl->id; slot->show_index = ci; slot->cl_id = cl_id;
        slot->to_buf = dmxe_buf_alloc(e, (uint32_t)N);
        slot->fbuf   = dmxe_buf_alloc(e, (uint32_t)N);
        slot->level_buf = dmxe_buf_alloc(e, 1);
        if (slot->to_buf==DMXE_INVALID_BUF || slot->fbuf==DMXE_INVALID_BUF ||
            slot->level_buf==DMXE_INVALID_BUF)
            COMPILE_FAIL("compile: arena exhausted (cuelist buffers)");
        slot->touched  = touched;            /* freed in dmx_show_engine_destroy */
        slot->fade_sec = cl->fade_sec; slot->off_fade_sec = cl->off_fade_sec;
        slot->current_cue = -1;   /* never played: no cue to report (a
                                     goto arms it; /runtime + /current
                                     then agree on the active cue) */
        slot->follow_at_us = 0;   /* no auto-follow until an operator goto */
        dmxe_buf_fill(e, slot->level_buf, 1.0f, 1);
        dmxe_buf_write(e, slot->to_buf, se->default_vals, (uint32_t)N);
        dmxe_buf_write(e, slot->fbuf,   se->default_vals, (uint32_t)N);
        dmxe_cuelist_set_fade(e, cl_id, (uint32_t)(cl->fade_sec * 1e6));

        if (any) {
            if (cl->n_cues > 0)
                fill_to_buf(se, &cl->cues[0], touched, dmxe_buf_ptr(e, slot->to_buf));
            dmxe_buf_t clbuf = dmxe_buf_alloc(e, (uint32_t)N);
            dmxe_buf_t sc    = dmxe_buf_alloc(e, (uint32_t)N);
            if (clbuf==DMXE_INVALID_BUF || sc==DMXE_INVALID_BUF)
                COMPILE_FAIL("compile: arena exhausted (cuelist fade)");
            for (int i = 0; i < N; i++) {
                if (!touched[i]) continue;
                dmxe_node_cuelist(e, clbuf+(uint32_t)i,
                                  slot->fbuf+(uint32_t)i,
                                  slot->to_buf+(uint32_t)i, 1, (uint8_t)cl_id);
                dmxe_node_scale(e, sc+(uint32_t)i, clbuf+(uint32_t)i, slot->level_buf, 1);
                dmxe_buf_t di = se->vals + (uint32_t)i;
                switch ((dmx_blend_t)se->attrs[i].blend) {
                case DMX_BLEND_HTP:  dmxe_node_max (e, di, di, sc+(uint32_t)i, 1); break;
                case DMX_BLEND_LTP:  dmxe_node_copy(e, di,    sc+(uint32_t)i, 1); break;
                case DMX_BLEND_MIN:  dmxe_node_min (e, di, di, sc+(uint32_t)i, 1); break;
                case DMX_BLEND_MULT: dmxe_node_mult(e, di, di, sc+(uint32_t)i, 1); break;
                }
            }
        }
        cl_count++;
    }

    /* ── pass 5: programmer (topmost LTP override) ────────────────
       Mirrors the TS engine: a coverage mask + value buffer, applied as
       a single full-width override between the effect rows that set a
       level and those that change it (pass 6), before grand master (pass 7).  Both buffers are plain arena memory the server/mirror
       rewrites live between ticks (dmx_show_apply_programmer), so
       programming any channel works instantly — no recompile, no
       per-attr cuelist nodes. */
    {
        se->prog_cov = dmxe_buf_alloc(e, (uint32_t)N);
        se->prog_val = dmxe_buf_alloc(e, (uint32_t)N);
        if (se->prog_cov==DMXE_INVALID_BUF || se->prog_val==DMXE_INVALID_BUF)
            COMPILE_FAIL("compile: arena exhausted (programmer)");
        dmxe_buf_fill(e, se->prog_cov, 0.0f, (uint32_t)N);
        dmxe_buf_write(e, se->prog_val, se->default_vals, (uint32_t)N);
        float *cov = dmxe_buf_ptr(e, se->prog_cov);
        float *pv  = dmxe_buf_ptr(e, se->prog_val);
        for (int pi = 0; pi < s->n_prog; pi++) {
            int ai = find_attr(se, s->prog[pi].fixture_id, s->prog[pi].sub_id,
                               s->prog[pi].channel_type);
            if (ai >= 0 && s->prog[pi].value >= 0.0f) {
                cov[ai] = 1.0f;
                pv[ai]  = s->prog[pi].value;
            }
        }
    }

    /* out = vals each tick (reset before effects accumulate) */
    dmxe_node_copy(e, se->out, se->vals, (uint32_t)N);

    /* ── pass 6: effects, around the programmer ─────────────────── */
    for (int ei = 0; ei < s->n_effects; ei++) {
        effect_t *eff = &s->effects[ei];
        eff_live_t *el = &se->effs[se->n_effs++];
        el->show_id = eff->id; el->row0 = se->n_rows; el->n_rows = eff->n_rows;
        el->level = el->to = eff->level; el->speed = effect_speed(s, eff);
        for (int ri = 0; ri < eff->n_rows; ri++) {
            if (se->n_rows >= CAP_EFF_ROWS)
                COMPILE_FAIL("compile: effect row cap exceeded");
            row_live_t *rl = &se->rows[se->n_rows++];
            rl->row = row_followed(s, eff->id, eff->rows[ri]);
            int *sel = se->scratch_sel;
            int k = resolve_group_attrs(s, se, rl->row.group_id, rl->row.channel_type, sel);
            if (k <= 0) continue;
            row_places(s, se, eff, &rl->row, sel, k, se->scratch_place);
            /* both allocs first, THEN raw pointers — a growth-triggering
               alloc invalidates earlier arena pointers (todo/24). */
            rl->params = dmxe_buf_alloc(e, DMXE_FX_PARAMS);
            rl->sel = dmxe_buf_alloc(e, 2u * (uint32_t)k);
            if (rl->params==DMXE_INVALID_BUF || rl->sel==DMXE_INVALID_BUF)
                COMPILE_FAIL("compile: arena exhausted (effect row)");
            float *to = dmxe_buf_ptr(e, rl->sel);
            for (int j = 0; j < k; j++) to[j] = (float)sel[j];   /* relative offsets into `out` */
            memcpy(to + k, se->scratch_place, (size_t)k * sizeof *to);
            rl->n = k;
            row_apply(se, el, rl, el->level);
        }
        if (eff->n_areas) {
            pixels_live_t *px = &el->px;
            uint32_t *place = (uint32_t *)se->scratch_sel;
            px->areas = (area_live_t *)calloc((size_t)eff->n_areas, sizeof *px->areas);
            if (!px->areas) COMPILE_FAIL("compile: out of memory (effect areas)");
            px->n_areas = eff->n_areas;
            int k = resolve_pixels(s, se, eff, place, px->areas);
            if (k) {
                px->place = (uint32_t *)malloc((size_t)k * sizeof *px->place);
                px->src = (int *)malloc((size_t)k * sizeof *px->src);
                px->levels = (float *)malloc(256 * sizeof *px->levels);
                px->sel = dmxe_buf_alloc(e, 2u * (uint32_t)k);
                px->all = dmxe_buf_alloc(e, 1);
                if (!px->place || !px->src || !px->levels || px->sel==DMXE_INVALID_BUF || px->all==DMXE_INVALID_BUF)
                    COMPILE_FAIL("compile: out of memory (effect pixels)");
                px->gamma = -1.0f;
                pixel_levels(px, eff->gamma);
                float *to = dmxe_buf_ptr(e, px->sel);
                for (int i = 0; i < N; i++) {
                    if (place[i] == PLACE_NONE) continue;
                    to[px->n] = (float)i;
                    to[k + px->n] = 0.0f;
                    px->place[px->n] = place[i];
                    px->src[px->n++] = pixel_color(eff, &se->attrs[i]);
                }
                dmxe_buf_fill(e, px->all, 0.0f, 1);
            }
            pixels_cut(px, eff);
        }
    }
    emit_effects(se, 0);
    /* programmer LTP override: out[i] = prog_val[i] where prog_cov[i] */
    dmxe_node_prog_override(e, se->out, se->prog_cov, se->prog_val, (uint32_t)N);
    emit_effects(se, 1);

    /* ── pass 7: grand master + quantize → wire ──────────────────── */
    for (int i = 0; i < N; i++) {
        attr_t *a = &se->attrs[i];
        int woff = attr_wire_off(se, a);
        if (a->invert)
            dmxe_node_mad(e, se->out+(uint32_t)i, se->out+(uint32_t)i, -1.0f, 1.0f, 1);
        /* per-group masters scale the channel (live): out[i] *= all groups */
        for (uint32_t mask = se->attr_masks[i]; mask; ) {
            int bi = __builtin_ctz(mask); mask &= mask - 1;
            dmxe_node_scale(e, se->out+(uint32_t)i, se->out+(uint32_t)i,
                            se->masters[bi].buf, 1);
        }
        if (a->res == DMX_RES_16BIT) {
            if (woff + 1 >= total_wire) continue;
            if (a->react_gm)
                dmxe_node_scale(e, se->out+(uint32_t)i, se->out+(uint32_t)i, se->gm, 1);
            dmxe_node_quantize_16(e, se->wire+(uint32_t)woff, se->out+(uint32_t)i, 1);
        } else {
            if (a->react_gm)
                dmxe_node_scale_quantize_8(e, se->wire+(uint32_t)woff,
                                           se->out+(uint32_t)i, se->gm, 1);
            else
                dmxe_node_quantize_8(e, se->wire+(uint32_t)woff,
                                     se->out+(uint32_t)i, 1);
        }
    }

    if (dmxe_compile(e) != 0) {
        const char *ee = dmxe_error(e);
        snprintf(se->error, sizeof(se->error), "compile: %s", ee ? ee : "graph failed");
        set_err(s, se->error);
        dmx_show_engine_destroy(se); return NULL;
    }
    groups_free(&se->groups);                      /* only the passes above read them */
    free(se->fix_attrs); se->fix_attrs = NULL;
    free(se->scratch_sel); se->scratch_sel = NULL;
    free(se->scratch_place); se->scratch_place = NULL;
    return se;
}

void dmx_show_engine_destroy(dmx_show_engine_t *se)
{
    if (!se) return;
    for (int i = 0; i < se->n_cls; i++) free(se->cls[i].touched);
    for (int i = 0; i < se->n_effs; i++) {
        pixels_live_t *px = &se->effs[i].px;
        free(px->areas); free(px->place); free(px->src); free(px->levels);
    }
    if (se->eng) dmxe_engine_destroy(se->eng);
    free(se->attrs);
    free(se->default_vals);
    free(se->universes);
    free(se->uni_wire_off);
    free(se->masters);
    free(se->attr_masks);
    groups_free(&se->groups);
    free(se->fix_attrs);
    free(se->scratch_sel);
    free(se->scratch_place);
    free(se);
}
const char *dmx_show_engine_error(const dmx_show_engine_t *se)
{ return (se && se->error[0]) ? se->error : NULL; }

uint32_t dmx_show_arena_estimate(const dmx_show_engine_t *se)
{ return se ? se->arena_estimate : 0u; }

uint32_t dmx_show_arena_used(const dmx_show_engine_t *se)
{ return se ? dmxe_arena_used(se->eng) : 0u; }

uint32_t dmx_show_arena_capacity(const dmx_show_engine_t *se)
{ return se ? dmxe_arena_capacity(se->eng) : 0u; }

/* Forward decls used by tick's auto-follow path (defs below live controls). */
static cl_slot_t *cl_by_id(dmx_show_engine_t *se, dmx_id_t id);
static void snapshot_go(dmx_show_engine_t *se, cl_slot_t *slot, uint32_t fade_us);
static void fill_to_buf(dmx_show_engine_t *se, cue_t *c,
                        const uint8_t *touched, float *to_buf);
static void schedule_follow(dmx_show_engine_t *se, cl_slot_t *slot);
static void fire_cue_index(dmx_show_engine_t *se, cl_slot_t *slot, int qi);

void dmx_show_tick(dmx_show_engine_t *se, uint64_t delta_us)
{
    if (!se || !se->eng) return;
    se->n_follow = 0;
    for (int i = 0; i < se->n_effs; i++) {
        eff_live_t *el = &se->effs[i];
        if (!effect_running(el)) continue;
        el->cycles += (double)delta_us * 1e-6 * el->speed;
        if (el->left_us > 0.0) {
            double part = (double)delta_us / el->left_us;
            el->left_us = part < 1.0 ? el->left_us - (double)delta_us : 0.0;
            el->level = part < 1.0 ? el->level + (el->to - el->level) * (float)part : el->to;
            effect_apply(se, el);
        } else for (int r = 0; r < el->n_rows; r++) row_seek(se, el, &se->rows[el->row0 + r]);
    }
    dmxe_tick(se->eng, delta_us);

    /* Auto-follow: after the clock advances, any cuelist whose follow
       deadline has passed advances to the next cue (looping at end).
       Protocol: follow == 0 means none; >0 is seconds after the cue's
       own delay+fade completes. The new /current is recorded so the
       server can push the state leaf — clients sync without impulses. */
    if (!se->src) return;
    uint64_t now = dmxe_time_us(se->eng);
    for (int i = 0; i < se->n_cls; i++) {
        cl_slot_t *slot = &se->cls[i];
        if (slot->follow_at_us == 0 || now < slot->follow_at_us) continue;
        cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
        if (cl->n_cues <= 0) { slot->follow_at_us = 0; continue; }
        int next = slot->current_cue + 1;
        if (next < 0 || next >= cl->n_cues) next = 0;   /* loop */
        fire_cue_index(se, slot, next);
        if (se->n_follow < (int)DMXE_MAX_CLISTS) {
            se->follow_ids[se->n_follow] = slot->show_id;
            se->follow_cues[se->n_follow] = cl->cues[next].cue_id;
            se->n_follow++;
        }
    }
}

int dmx_show_drain_follow(dmx_show_engine_t *se, dmx_id_t *out_ids,
                          float *out_cues, int max)
{
    if (!se || max <= 0) return 0;
    int n = se->n_follow < max ? se->n_follow : max;
    if (out_ids)  memcpy(out_ids,  se->follow_ids,  (size_t)n * sizeof(dmx_id_t));
    if (out_cues) memcpy(out_cues, se->follow_cues, (size_t)n * sizeof(float));
    se->n_follow = 0;
    return n;
}

int dmx_show_wire_u8(const dmx_show_engine_t *se, int universe, uint8_t *out512)
{
    if (!se || !out512) return -1;
    int ui = uni_index((dmx_show_engine_t *)se, universe);
    if (ui < 0) return -1;
    int off = se->uni_wire_off[ui];
    const float *w = dmxe_buf_read(se->eng, se->wire);
    if (!w) return -1;
    for (int i = 0; i < 512; i++) {
        float v = w[off + i];
        if (v < 0.0f) v = 0.0f; if (v > 255.0f) v = 255.0f;
        out512[i] = (uint8_t)(v + 0.5f);
    }
    return 0;
}

uint32_t dmx_show_num_universes(const dmx_show_engine_t *se)
{ return se ? (uint32_t)se->n_universes : 0; }
uint64_t dmx_show_time_us(const dmx_show_engine_t *se)
{ return se ? dmxe_time_us(se->eng) : 0; }

/* Push the show's programmer entries into the compiled engine's live
   coverage/value buffers (OP_S_PROG_OVERRIDE).  Call after every
   programmer mutation (set/clear/release) so the DMX output follows
   without a recompile.  Covered attrs get their value; everything else
   passes through the composed cuelist/effect result untouched. */
void dmx_show_apply_programmer(dmx_show_engine_t *se)
{
    if (!se || !se->eng || !se->src) return;
    const dmx_show_t *s = se->src;
    int N = se->n_attrs;
    float *cov = dmxe_buf_ptr(se->eng, se->prog_cov);
    float *pv  = dmxe_buf_ptr(se->eng, se->prog_val);
    if (!cov || !pv) return;
    memset(cov, 0, (size_t)N * sizeof(float));
    memcpy(pv, se->default_vals, (size_t)N * sizeof(float));
    for (int pi = 0; pi < s->n_prog; pi++) {
        int ai = find_attr(se, s->prog[pi].fixture_id, s->prog[pi].sub_id,
                           s->prog[pi].channel_type);
        if (ai >= 0 && s->prog[pi].value >= 0.0f) {
            cov[ai] = 1.0f;
            pv[ai]  = s->prog[pi].value;
        }
    }
}
uint32_t dmx_show_program_len(const dmx_show_engine_t *se)
{ return se ? dmxe_program_len(se->eng) : 0; }

/* ── live controls ─────────────────────────────────────────────────── */

void dmx_show_grand_master(dmx_show_engine_t *se, float level)
{
    if (!se) return;
    if (level < 0.0f) level = 0.0f; if (level > 1.0f) level = 1.0f;
    dmxe_buf_fill(se->eng, se->gm, level, 1);
}

void dmx_show_group_master(dmx_show_engine_t *se, dmx_id_t group_id, float level)
{
    if (!se) return;
    if (level < 0.0f) level = 0.0f; if (level > 1.0f) level = 1.0f;
    for (int i = 0; i < se->n_masters; i++)
        if (se->masters[i].group_id == group_id) {
            dmxe_buf_fill(se->eng, se->masters[i].buf, level, 1);
            return;
        }
}

static cl_slot_t *cl_by_id(dmx_show_engine_t *se, dmx_id_t id)
{
    for (int i = 0; i < se->n_cls; i++) if (se->cls[i].show_id == id) return &se->cls[i];
    return NULL;
}

static void snapshot_go(dmx_show_engine_t *se, cl_slot_t *slot, uint32_t fade_us)
{
    const float *vals = dmxe_buf_read(se->eng, se->vals);
    float *fbuf = dmxe_buf_ptr(se->eng, slot->fbuf);
    if (vals && fbuf) memcpy(fbuf, vals, (size_t)se->n_attrs * sizeof(float));
    dmxe_cuelist_set_fade(se->eng, slot->cl_id, fade_us);
    dmxe_cuelist_play(se->eng, slot->cl_id, 0);
}

/* Schedule auto-follow for the slot's current cue. follow<=0 → none
   (protocol: 0 = disabled). Deadline = now + delay + fade + follow. */
static void schedule_follow(dmx_show_engine_t *se, cl_slot_t *slot)
{
    slot->follow_at_us = 0;
    if (!se || !se->src || !slot || slot->current_cue < 0) return;
    cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
    if (slot->current_cue >= cl->n_cues) return;
    cue_t *c = &cl->cues[slot->current_cue];
    if (c->auto_follow_sec <= 0.0f) return;
    double wait = (double)c->delay_sec + (double)c->fade_sec + (double)c->auto_follow_sec;
    if (wait < 0.0) wait = 0.0;
    slot->follow_at_us = dmxe_time_us(se->eng) + (uint64_t)(wait * 1e6);
}

/* Make cue index `qi` (-1: none) the current one of a slot, and its effects the ones that run: those that it
   names fade to their level, those that only the cue before it named fade out, or to what another cuelist wants. */
static void slot_take(dmx_show_engine_t *se, cl_slot_t *slot, int qi, uint32_t fade_us)
{
    const cuelist_t *cl = &se->src->cuelists[slot->show_index];
    const cue_t *was = slot_cue(se, slot);
    for (int i = 0; i < se->n_effs; i++) se->shown[i] = se->effs[i].level * effect_master(se, se->effs[i].show_id);
    slot->current_cue = qi;
    slot->cue_id = qi >= 0 ? cl->cues[qi].cue_id : 0.0f;
    const cue_t *now = slot_cue(se, slot);
    for (int i = 0; i < se->n_effs; i++) {
        eff_live_t *el = &se->effs[i];
        const dmx_cue_effect_t *fx = now ? fx_of(now->fx, now->n_fx, el->show_id) : NULL;
        if (!fx && !(was && fx_of(was->fx, was->n_fx, el->show_id))) continue;
        float level, master;
        if (!cues_want(se, el->show_id, &level, &master)) master = 1.0f;
        /* the output goes on from where it is, also when the level that dims it is another one now */
        if (master > 0.0f) { el->level = se->shown[i] / master; if (el->level > 1.0f) el->level = 1.0f; }
        effect_fade(se, el, fx ? fx->level : level, fade_us);
        el->taken = 1;
    }
}

/* Load cue index `qi` as the target and crossfade to it; reschedule follow. */
static void fire_cue_index(dmx_show_engine_t *se, cl_slot_t *slot, int qi)
{
    cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
    if (qi < 0 || qi >= cl->n_cues) return;
    uint32_t fade_us = (uint32_t)(cl->cues[qi].fade_sec * 1e6);
    slot_take(se, slot, qi, fade_us);
    fill_to_buf(se, &cl->cues[qi], slot->touched, dmxe_buf_ptr(se->eng, slot->to_buf));
    snapshot_go(se, slot, fade_us);
    schedule_follow(se, slot);
}

void dmx_show_cuelist_go(dmx_show_engine_t *se, dmx_id_t cl_id)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    snapshot_go(se, slot, (uint32_t)(slot->fade_sec * 1e6));
    schedule_follow(se, slot);
}

void dmx_show_cuelist_off(dmx_show_engine_t *se, dmx_id_t cl_id)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    slot_take(se, slot, -1, (uint32_t)(slot->off_fade_sec * 1e6));   /* released: no active cue to report */
    slot->follow_at_us = 0;   /* cancel pending auto-follow */
    dmxe_buf_write(se->eng, slot->to_buf, se->default_vals, (uint32_t)se->n_attrs);
    snapshot_go(se, slot, (uint32_t)(slot->off_fade_sec * 1e6));
}

void dmx_show_cuelist_goto(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
    int qi = find_cue(cl, cue_id);
    if (qi < 0) { dmx_show_cuelist_go(se, cl_id); return; }
    fire_cue_index(se, slot, qi);
}

void dmx_show_cuelist_back(dmx_show_engine_t *se, dmx_id_t cl_id)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot || slot->current_cue < 0) return;
    int qi = slot->current_cue - 1;
    if (qi < 0) { dmx_show_cuelist_off(se, cl_id); return; }
    fire_cue_index(se, slot, qi);
}

void dmx_show_cuelist_level(dmx_show_engine_t *se, dmx_id_t cl_id, float level)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    if (level < 0.0f) level = 0.0f; if (level > 1.0f) level = 1.0f;
    dmxe_buf_fill(se->eng, slot->level_buf, level, 1);
    for (int i = 0; i < se->n_effs; i++) if (effect_running(&se->effs[i])) effect_apply(se, &se->effs[i]);
}

/* Default fade / off-fade times, live (no recompile). These are read at
   GO / off time to set the engine crossfade duration, so updating the
   slot here makes the next trigger use the new value; steady-state output
   is unaffected. */
void dmx_show_cuelist_set_fade(dmx_show_engine_t *se, dmx_id_t cl_id, float fade_sec)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    if (fade_sec < 0.0f) fade_sec = 0.0f;
    slot->fade_sec = fade_sec;
}
void dmx_show_cuelist_set_off_fade(dmx_show_engine_t *se, dmx_id_t cl_id, float off_fade_sec)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    if (off_fade_sec < 0.0f) off_fade_sec = 0.0f;
    slot->off_fade_sec = off_fade_sec;
}

/* Live-update a cue's crossfade TARGET so editing a cue value reaches the
   running output without a recompile. If `cue_id` is the cuelist's current
   cue, refill its to_buf from the (already-mutated) model; otherwise this
   is a no-op (the cue isn't live). The "from" snapshot is left alone, so a
   cue edited mid-fade retargets the in-progress fade. */
void dmx_show_refresh_cue_target(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id)
{
    if (!se || !se->eng || !se->src) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot || slot->current_cue < 0) return;
    const dmx_show_t *s = se->src;
    const cuelist_t *cl = &s->cuelists[slot->show_index];
    if (slot->current_cue >= cl->n_cues) return;
    if (cl->cues[slot->current_cue].cue_id != cue_id) return;  /* not active */
    fill_to_buf(se, (cue_t *)&cl->cues[slot->current_cue], slot->touched,
                dmxe_buf_ptr(se->eng, slot->to_buf));
}

static eff_live_t *effect_live(const dmx_show_engine_t *se, dmx_id_t id)
{
    for (int i = 0; se && i < se->n_effs; i++)
        if (se->effs[i].show_id == id) return (eff_live_t *)&se->effs[i];
    return NULL;
}

void dmx_show_effect_level(dmx_show_engine_t *se, dmx_id_t eff_id, float level)
{
    eff_live_t *el = effect_live(se, eff_id);
    if (!el || (el->left_us > 0.0 && fabsf(el->to - level) < 1e-4f)) return;
    effect_fade(se, el, level, 0.0);
    el->taken = 0;
}

int dmx_show_effect_taken(dmx_show_engine_t *se, int i, dmx_id_t *id, float *level)
{
    if (!se || i < 0 || i >= se->n_effs) return -1;
    eff_live_t *el = &se->effs[i];
    int taken = el->taken;
    el->taken = 0;
    *id = el->show_id;
    *level = el->to;
    return taken;
}

void dmx_show_refresh_cue_effects(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id,
                                  const dmx_cue_effect_t *was, int n_was)
{
    cl_slot_t *slot = se ? cl_by_id(se, cl_id) : NULL;
    const cue_t *now = slot ? slot_cue(se, slot) : NULL;
    if (!now || now->cue_id != cue_id) return;
    for (int i = 0; i < se->n_effs; i++) {
        eff_live_t *el = &se->effs[i];
        const dmx_cue_effect_t *a = fx_of(was, n_was, el->show_id), *b = fx_of(now->fx, now->n_fx, el->show_id);
        if (!a == !b && (!a || a->level == b->level)) continue;
        float level, master;
        cues_want(se, el->show_id, &level, &master);
        effect_fade(se, el, b ? b->level : level, 0.0);
        el->taken = 1;
    }
}

void dmx_show_effect_seek(dmx_show_engine_t *se, dmx_id_t eff_id, double cycles)
{
    eff_live_t *el = effect_live(se, eff_id);
    if (!el) return;
    el->cycles = cycles;
    for (int r = 0; r < el->n_rows; r++) row_seek(se, el, &se->rows[el->row0 + r]);
}

int dmx_show_effect_pixels(dmx_show_engine_t *se, dmx_id_t eff_id, const uint8_t *rgb, uint32_t len)
{
    eff_live_t *el = effect_live(se, eff_id);
    if (!el || !el->px.n || !effect_running(el) || len != 3u * (uint32_t)el->px.cells) return -1;
    pixels_live_t *px = &el->px;
    float *to = dmxe_buf_ptr(se->eng, px->sel) + px->n;
    for (int k = 0; k < px->n; k++) to[k] = px->levels[rgb[px->src[k]]];
    if (!px->seen) { px->seen = 1; effect_apply(se, el); }
    return 0;
}

void dmx_show_apply_effect(dmx_show_engine_t *se, dmx_id_t eff_id)
{
    eff_live_t *el = effect_live(se, eff_id);
    int ei = el ? find_effect(se->src, eff_id) : -1;
    if (ei < 0) return;
    const effect_t *eff = &se->src->effects[ei];
    el->speed = effect_speed(se->src, eff);
    if (el->px.n) pixel_levels(&el->px, eff->gamma);     /* from the next frame on, as the cells */
    if (el->px.n_areas) pixels_cut(&el->px, eff);
    for (int r = 0; r < el->n_rows && r < eff->n_rows; r++) {
        row_live_t *rl = &se->rows[el->row0 + r];
        const dmx_effect_row_t was = rl->row;
        rl->row = row_followed(se->src, eff_id, eff->rows[r]);
        /* compiled into the graph: these wait for the next compile */
        rl->row.group_id = was.group_id; rl->row.channel_type = was.channel_type;
        rl->row.curve_id = was.curve_id; rl->row.mode = was.mode;
    }
    effect_apply(se, el);
}

void dmx_show_apply_effects(dmx_show_engine_t *se)
{ for (int i = 0; se && i < se->n_effs; i++) dmx_show_apply_effect(se, se->effs[i].show_id); }

/* After se->default_vals[] + the `base` arena were rewritten for some
   attrs, refresh the engine state that falls back to those defaults so
   output matches a recompile: active cuelist targets (re-filled from the
   current cue — the "from" snapshot is a historical capture, left alone)
   and the programmer value buffer (re-copied from default_vals, then
   explicit programmer values overlaid). */
static void refresh_default_dependents(dmx_show_engine_t *se)
{
    const dmx_show_t *s = se->src;
    for (int ci = 0; ci < se->n_cls; ci++) {
        cl_slot_t *slot = &se->cls[ci];
        if (slot->current_cue < 0) continue;
        const cuelist_t *cl = &s->cuelists[slot->show_index];
        if (slot->current_cue >= cl->n_cues) continue;
        fill_to_buf(se, (cue_t *)&cl->cues[slot->current_cue], slot->touched,
                    dmxe_buf_ptr(se->eng, slot->to_buf));
    }
    dmx_show_apply_programmer(se);
}

/* Live-update a channel type's default value across every patched attr
   of that type, WITHOUT recompiling. The per-attr home value lives in
   the engine's `base` arena buffer (copied into `vals` at the start of
   every tick by a graph node), so writing it there takes effect on the
   next tick. No-op if the engine is NULL (compile pending / empty show):
   the model is already updated, the pending compile bakes it. */
void dmx_show_set_channel_type_default(dmx_show_engine_t *se, dmx_id_t ct_id,
                                       float value)
{
    if (!se || !se->eng || !se->src) return;
    float *base = dmxe_buf_ptr(se->eng, se->base);
    if (!base) return;
    for (int i = 0; i < se->n_attrs; i++) {
        if (se->attrs[i].channel_type != ct_id) continue;
        se->default_vals[i] = value;
        base[i] = value;
    }
    refresh_default_dependents(se);
}

/* Live-update a fixture-type channel slot's default value across every
   fixture of that type (same base-arena home value, keyed by the slot's
   channel_type + sub_id). No recompile. */
void dmx_show_set_ft_channel_default(dmx_show_engine_t *se, dmx_id_t ft_id,
                                     int slot, float value)
{
    if (!se || !se->eng || !se->src || slot < 0) return;
    const dmx_show_t *s = se->src;
    int fi = find_ft(s, ft_id);
    if (fi < 0 || slot >= s->ftypes[fi].n_chans) return;
    dmx_id_t ct  = s->ftypes[fi].chans[slot].channel_type;
    int        sub = s->ftypes[fi].chans[slot].sub_id;
    float *base = dmxe_buf_ptr(se->eng, se->base);
    if (!base) return;
    for (int fixi = 0; fixi < s->n_fixtures; fixi++) {
        if (s->fixtures[fixi].ft_id != ft_id) continue;
        int ai = find_attr(se, s->fixtures[fixi].id, sub, ct);
        if (ai >= 0) { se->default_vals[ai] = value; base[ai] = value; }
    }
    refresh_default_dependents(se);
}
/* ── Snap a cuelist to a cue (no fade) ────────────────────────────────
   Like goto, but with a ~0 crossfade so the target is reached on the
   next tick.  Used by the browser mirror when it adopts the server's
   live state (the server may already be at the cue; fading would lag). */
void dmx_show_cuelist_snap(dmx_show_engine_t *se, dmx_id_t cl_id, float cue_id)
{
    if (!se) return;
    cl_slot_t *slot = cl_by_id(se, cl_id);
    if (!slot) return;
    cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
    int qi = find_cue(cl, cue_id);
    if (qi < 0) return;
    slot->current_cue = qi;     /* its effects stay as they are: their levels are restored on their own */
    slot->cue_id = cue_id;
    fill_to_buf(se, &cl->cues[qi], slot->touched, dmxe_buf_ptr(se->eng, slot->to_buf));
    snapshot_go(se, slot, 1);   /* 1us fade -> progress 1 on the next tick */
    /* Mirror adopt: do NOT arm auto-follow — the server is authoritative
       and will push /current when its own follow fires. */
    slot->follow_at_us = 0;
}

/* ═══════════════════════════════════════════════════════════════════ */
/*  Readback + structural edits for the protocol layer (OSC server)     */
/* ═══════════════════════════════════════════════════════════════════ */

void dmx_show_clear_error(dmx_show_t *s)
{ if (s) s->error[0] = 0; }

/* Live engine state readback — current active cue id (float) and the
   cuelist master level.  Returns -1 if the cuelist isn't compiled. */
int dmx_show_engine_cuelist(const dmx_show_engine_t *se, dmx_id_t cl_id,
                            float *current_cue, float *level)
{
    if (!se) return -1;
    cl_slot_t *slot = cl_by_id((dmx_show_engine_t *)se, cl_id);
    if (!slot) return -1;
    if (current_cue) {
        *current_cue = 0.0f;
        if (slot->current_cue >= 0) {
            cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
            if (slot->current_cue < cl->n_cues)
                *current_cue = cl->cues[slot->current_cue].cue_id;
        }
    }
    if (level) {
        const float *lv = dmxe_buf_read(se->eng, slot->level_buf);
        *level = lv ? lv[0] : 1.0f;
    }
    return 0;
}

int dmx_show_effect_run(const dmx_show_engine_t *se, int i, dmx_effect_run_t *out)
{
    if (!se || i < 0 || i >= se->n_effs) return -1;
    const eff_live_t *el = &se->effs[i];
    *out = (dmx_effect_run_t){ el->show_id, effect_running(el), el->speed, el->cycles, el->px.cut };
    return 0;
}

int dmx_show_effect_cells(const dmx_show_engine_t *se, dmx_id_t eff_id, int k)
{
    const eff_live_t *el = effect_live(se, eff_id);
    return el && k >= 0 && k < el->px.n_areas ? el->px.areas[k].cells : -1;
}

int dmx_show_effect_row_look(const dmx_show_engine_t *se, dmx_id_t eff_id, int row,
                             float *form, int points, float *phases, int cap)
{
    const eff_live_t *el = effect_live(se, eff_id);
    if (!el || row < 0 || row >= el->n_rows) return -1;
    const row_live_t *rl = &se->rows[el->row0 + row];
    for (int i = 0; i < points; i++)
        form[i] = dmxe_form_at(se->eng, rl->row.curve_id, points > 1 ? (float)i / (float)(points - 1) : 0.0f,
                               rl->row.swing, rl->row.width, rl->row.seed);
    if (!rl->n) return 0;
    const float *p = dmxe_buf_read(se->eng, rl->params), *place = dmxe_buf_read(se->eng, rl->sel) + rl->n;
    for (int k = 0; k < rl->n && k < cap; k++) {
        float t = p[DMXE_FX_PHASE] - p[DMXE_FX_SPREAD] * place[k];
        phases[k] = t - floorf(t);
    }
    return rl->n;
}

/* ── live-state preservation across recompiles ────────────────────────
   The snap struct itself lives in dmx_show_internal.h: the server layer
   (osc_proto.c, show_json.c) also reads it — capture/restore is the
   model's readback contract, the JSON writer formats it. */

dmx_show_runtime_snap_t *dmx_show_runtime_capture(const dmx_show_engine_t *se)
{
    if (!se || !se->eng || !se->src) return NULL;
    dmx_show_runtime_snap_t *snap = (dmx_show_runtime_snap_t *)calloc(1, sizeof(*snap));
    if (!snap) return NULL;
    snap->time_us = dmx_show_time_us(se);

    /* Grand master + wired group masters (live scalars — a recompile
       builds a fresh engine with defaults, so they must be captured
       like the cuelist/effect state below). */
    { const float *g = dmxe_buf_read(se->eng, se->gm);
      snap->grand_master = g ? g[0] : 1.0f; }
    for (int i = 0; i < se->n_masters; i++) {
        dmx_show_snap_gm_t *ng = (dmx_show_snap_gm_t *)realloc(
            snap->gms, (size_t)(snap->n_gms + 1) * sizeof(*snap->gms));
        if (!ng) { dmx_show_runtime_snap_free(snap); return NULL; }
        snap->gms = ng;
        const float *lv = dmxe_buf_read(se->eng, se->masters[i].buf);
        snap->gms[snap->n_gms].group = se->masters[i].group_id;
        snap->gms[snap->n_gms].level = lv ? lv[0] : 1.0f;
        snap->n_gms++;
    }

    /* Active cue ids (only when actually playing — same semantics as the
       /runtime JSON) + master levels (default 1.0). */
    for (int i = 0; i < se->n_cls; i++) {
        const cl_slot_t *slot = &se->cls[i];
        float cue = 0.0f, level = 1.0f;
        if (slot->current_cue >= 0 && dmxe_cuelist_playing(se->eng, slot->cl_id)) cue = slot->cue_id;
        { const float *lv = dmxe_buf_read(se->eng, slot->level_buf);
          level = lv ? lv[0] : 1.0f; }
        dmx_show_snap_cl_t *nc =
            (dmx_show_snap_cl_t *)realloc(snap->cls, (size_t)(snap->n_cls + 1) * sizeof(*snap->cls));
        if (!nc) { dmx_show_runtime_snap_free(snap); return NULL; }
        snap->cls = nc;
        snap->cls[snap->n_cls].id = slot->show_id;
        snap->cls[snap->n_cls].cue = cue;
        snap->cls[snap->n_cls].level = level;
        snap->n_cls++;
    }
    /* How much of each effect there is, where it is and what it shows (its rows
       and areas live in the model and survive a recompile on their own). */
    for (int i = 0; i < se->n_effs; i++) {
        const eff_live_t *e = &se->effs[i];
        dmx_show_snap_eff_t *ne =
            (dmx_show_snap_eff_t *)realloc(snap->effs, (size_t)(snap->n_effs + 1) * sizeof(*snap->effs));
        if (!ne) { dmx_show_runtime_snap_free(snap); return NULL; }
        snap->effs = ne;
        dmx_show_snap_eff_t *to = &snap->effs[snap->n_effs++];
        *to = (dmx_show_snap_eff_t){ e->show_id, e->level, e->to, e->left_us, e->cycles, e->taken, NULL, 0 };
        if (!e->px.n || !e->px.seen || !effect_running(e)) continue;
        to->pixels = (chan_val_t *)malloc((size_t)e->px.n * sizeof *to->pixels);
        if (!to->pixels) { dmx_show_runtime_snap_free(snap); return NULL; }
        const float *sel = dmxe_buf_read(se->eng, e->px.sel);
        for (int k = 0; k < e->px.n; k++) {
            const attr_t *a = &se->attrs[(int)sel[k]];
            to->pixels[to->n_pixels++] = (chan_val_t){ a->fixture_id, a->sub_id, a->channel_type, sel[e->px.n + k] };
        }
    }
    return snap;
}

/* The levels of the last frame, until the next one comes. */
static void pixels_restore(dmx_show_engine_t *se, eff_live_t *el, const dmx_show_snap_eff_t *was)
{
    if (!el->px.n || !was->n_pixels) return;
    float *sel = dmxe_buf_ptr(se->eng, el->px.sel);
    for (int i = 0; i < was->n_pixels; i++) {
        const chan_val_t *v = &was->pixels[i];
        int ai = find_attr(se, v->fixture_id, v->sub_id, v->channel_type), lo = 0, hi = el->px.n;
        while (lo < hi) { int mid = (lo + hi) / 2; if ((int)sel[mid] < ai) lo = mid + 1; else hi = mid; }
        if (ai >= 0 && lo < el->px.n && (int)sel[lo] == ai) sel[el->px.n + lo] = v->value;
    }
    el->px.seen = 1;
    effect_apply(se, el);
}

void dmx_show_runtime_restore(dmx_show_engine_t *se, const dmx_show_runtime_snap_t *snap)
{
    if (!se || !snap) return;
    /* Re-apply levels + snap active cues first (the snap's ~1 us fade
       then completes during the clock restore below), then effect levels,
       then restore the engine clock. The clock step is a single large
       tick — the fresh engine has no fades or auto-follows armed, and
       the engine math is time-based, so one large step is equivalent to
       many small ones (keeps the mirror's time-alignment in lockstep). */
    dmx_show_grand_master(se, snap->grand_master);
    for (int i = 0; i < snap->n_gms; i++)
        dmx_show_group_master(se, snap->gms[i].group, snap->gms[i].level);
    for (int i = 0; i < snap->n_cls; i++) {
        dmx_show_cuelist_level(se, snap->cls[i].id, snap->cls[i].level);
        if (snap->cls[i].cue > 0.0f)
            dmx_show_cuelist_snap(se, snap->cls[i].id, snap->cls[i].cue);
    }
    for (int i = 0; i < snap->n_effs; i++)
        dmx_show_effect_level(se, snap->effs[i].id, snap->effs[i].level);
    uint64_t t0 = dmx_show_time_us(se);
    if (snap->time_us > t0) dmx_show_tick(se, snap->time_us - t0);
    for (int i = 0; i < snap->n_effs; i++) {        /* the clock step ran them too */
        eff_live_t *el = effect_live(se, snap->effs[i].id);
        if (!el) continue;
        el->to = snap->effs[i].to;
        el->left_us = snap->effs[i].left_us;
        el->taken = snap->effs[i].taken;
        dmx_show_effect_seek(se, el->show_id, snap->effs[i].cycles);
        pixels_restore(se, el, &snap->effs[i]);
    }
}

void dmx_show_runtime_snap_free(dmx_show_runtime_snap_t *snap)
{
    if (!snap) return;
    free(snap->cls);
    for (int i = 0; i < snap->n_effs; i++) free(snap->effs[i].pixels);
    free(snap->effs);
    free(snap->gms);
    free(snap);
}

/* ── deletes (compacting) ──────────────────────────────────────────── */
int dmx_show_delete_family(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_fam(s, id); if (i < 0) return fail_i(s, "delete_family: unknown id");
    drop_at(s->families, &s->n_families, i, sizeof *s->families);
    return 0;
}
int dmx_show_delete_channel_type(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_chtype(s, id); if (i < 0) return fail_i(s, "delete_channel_type: unknown id");
    drop_at(s->chtypes, &s->n_chtypes, i, sizeof *s->chtypes);
    return 0;
}
int dmx_show_delete_fixture_type(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_ft(s, id); if (i < 0) return fail_i(s, "delete_fixture_type: unknown id");
    ft_free(&s->ftypes[i]);
    drop_at(s->ftypes, &s->n_ftypes, i, sizeof *s->ftypes);
    return 0;
}
int dmx_show_delete_fixture(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_fix(s, id); if (i < 0) return fail_i(s, "delete_fixture: unknown id");
    drop_at(s->fixtures, &s->n_fixtures, i, sizeof *s->fixtures);
    return 0;
}
int dmx_show_delete_group(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_group(s, id); if (i < 0) return fail_i(s, "delete_group: unknown id");
    group_free(&s->groups[i]);
    drop_at(s->groups, &s->n_groups, i, sizeof *s->groups);
    return 0;
}
int dmx_show_delete_preset(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_preset(s, id); if (i < 0) return fail_i(s, "delete_preset: unknown id");
    preset_free(&s->presets[i]);
    drop_at(s->presets, &s->n_presets, i, sizeof *s->presets);
    return 0;
}
int dmx_show_delete_cuelist(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_cuelist(s, id); if (i < 0) return fail_i(s, "delete_cuelist: unknown id");
    cuelist_free(&s->cuelists[i]);
    drop_at(s->cuelists, &s->n_cuelists, i, sizeof *s->cuelists);
    return 0;
}
int dmx_show_delete_effect(dmx_show_t *s, dmx_id_t id)
{
    if (!s) return -1;
    int i = find_effect(s, id); if (i < 0) return fail_i(s, "delete_effect: unknown id");
    effect_free(&s->effects[i]);
    drop_at(s->effects, &s->n_effects, i, sizeof *s->effects);
    return 0;
}

/* ── item deletes ──────────────────────────────────────────────────── */
int dmx_show_ft_del_channel(dmx_show_t *s, dmx_id_t ft_id, int slot)
{
    if (!s) return -1;
    int fi = find_ft(s, ft_id); if (fi < 0) return fail_i(s, "ft_del_channel: unknown ft");
    ft_t *ft = &s->ftypes[fi];
    if (slot < 0 || slot >= ft->n_chans) return fail_i(s, "ft_del_channel: bad slot");
    drop_at(ft->chans, &ft->n_chans, slot, sizeof *ft->chans);
    return 0;
}
int dmx_show_ft_del_gobo(dmx_show_t *s, dmx_id_t ft_id, int slot)
{
    if (!s) return -1;
    int fi = find_ft(s, ft_id); if (fi < 0) return fail_i(s, "ft_del_gobo: unknown ft");
    ft_t *ft = &s->ftypes[fi];
    if (slot < 0 || slot >= ft->n_gobos) return fail_i(s, "ft_del_gobo: bad slot");
    drop_at(ft->gobos, &ft->n_gobos, slot, sizeof *ft->gobos);
    return 0;
}
int dmx_show_ft_set_image(dmx_show_t *s, dmx_id_t ft_id, const char *url)
{
    if (!s || !url) return -1;
    int fi = find_ft(s, ft_id); if (fi < 0) return fail_i(s, "ft_set_image: unknown ft");
    snprintf(s->ftypes[fi].image, sizeof s->ftypes[fi].image, "%s", url);
    return 0;
}
int dmx_show_ft_add_gobo(dmx_show_t *s, dmx_id_t ft_id,
                         const char *name, const char *image)
{
    if (!s) return -1;
    int fi = find_ft(s, ft_id); if (fi < 0) return fail_i(s, "ft_add_gobo: unknown ft");
    ft_t *ft = &s->ftypes[fi];
    ROOM(fail_i, s, "ft_add_gobo", ft->gobos, ft->cap_gobos, ft->n_gobos, CAP_FT_GOBO);
    ft_gobo_t *g = &ft->gobos[ft->n_gobos];
    snprintf(g->name, sizeof g->name, "%s", name ? name : "");
    snprintf(g->image, sizeof g->image, "%s", image ? image : "");
    return ft->n_gobos++;
}
int dmx_show_group_del_line(dmx_show_t *s, dmx_id_t group_id, int line)
{
    if (!s) return -1;
    int gi = find_group(s, group_id); if (gi < 0) return fail_i(s, "group_del_line: unknown group");
    group_t *g = &s->groups[gi];
    if (line < 0 || line >= g->n_lines) return fail_i(s, "group_del_line: bad line");
    drop_at(g->lines, &g->n_lines, line, sizeof *g->lines);
    return 0;
}
int dmx_show_effect_del_row(dmx_show_t *s, dmx_id_t eff_id, int row)
{
    if (!s) return -1;
    int ei = find_effect(s, eff_id); if (ei < 0) return fail_i(s, "effect_del_row: unknown effect");
    effect_t *e = &s->effects[ei];
    if (row < 0 || row >= e->n_rows) return fail_i(s, "effect_del_row: bad row");
    drop_at(e->rows, &e->n_rows, row, sizeof *e->rows);
    return 0;
}
int dmx_show_cue_delete(dmx_show_t *s, dmx_id_t cl_id, float cue_id)
{
    if (!s) return -1;
    int ci = find_cuelist(s, cl_id); if (ci < 0) return fail_i(s, "cue_delete: unknown cuelist");
    cuelist_t *cl = &s->cuelists[ci];
    int qi = find_cue(cl, cue_id); if (qi < 0) return fail_i(s, "cue_delete: unknown cue");
    cue_free(&cl->cues[qi]);
    drop_at(cl->cues, &cl->n_cues, qi, sizeof *cl->cues);
    return 0;
}
int dmx_show_cue_del_entry(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                           dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id)
{
    if (!s) return -1;
    int ci = find_cuelist(s, cl_id); if (ci < 0) return fail_i(s, "cue_del_entry: unknown cuelist");
    int qi = find_cue(&s->cuelists[ci], cue_id);
    if (qi < 0) return fail_i(s, "cue_del_entry: unknown cue");
    cue_t *c = &s->cuelists[ci].cues[qi];
    if (!val_del(c->entries, &c->n_entries, fixture_id, sub_id, channel_type_id))
        return fail_i(s, "cue_del_entry: no such entry");
    return 0;
}
int dmx_show_preset_del_value(dmx_show_t *s, dmx_id_t preset_id,
                              dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id)
{
    if (!s) return -1;
    int pi = find_preset(s, preset_id); if (pi < 0) return fail_i(s, "preset_del_value: unknown preset");
    preset_t *p = &s->presets[pi];
    if (!val_del(p->vals, &p->n_vals, fixture_id, sub_id, channel_type_id))
        return fail_i(s, "preset_del_value: no such value");
    return 0;
}
