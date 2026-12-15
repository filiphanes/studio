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
 *     programmer (reserved cuelist slot, highest priority, LTP-replace)
 *     out[i] = vals[i]                                  (node_copy)
 *     for each effect row r:  out[r.idx] += lfo(r) * size_r   (gather/scatter)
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

static void ft_free(ft_t *f)            { free(f->chans); free(f->gobos); }
static void group_free(group_t *g)      { free(g->lines); }
static void preset_free(preset_t *p)    { free(p->vals); }
static void cue_free(cue_t *c)          { free(c->entries); }
static void effect_free(effect_t *e)    { free(e->rows); }
static void cuelist_free(cuelist_t *cl)
{
    for (int i = 0; i < cl->n_cues; i++) cue_free(&cl->cues[i]);
    free(cl->cues);
}

/* ── lifecycle ─────────────────────────────────────────────────────── */
dmx_show_t *dmx_show_create(void)
{ return (dmx_show_t *)calloc(1, sizeof(dmx_show_t)); }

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

/* ── speed masters (todo/06) ─────────────────────────────────────── */
int find_speedmaster(const dmx_show_t *s, dmx_id_t id)
{ for (int i = 0; i < s->n_speedmasters; i++) if (s->speedmasters[i].id == id) return i; return -1; }

dmx_id_t dmx_show_add_speedmaster(dmx_show_t *s, dmx_id_t id,
                                  const char *name, float bpm)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE || find_speedmaster(s, id) >= 0)
        return fail(s, "speedmaster: duplicate id");
    if (s->n_speedmasters >= CAP_SPEEDMASTERS)
        return fail(s, "speedmaster: cap reached");
    speedmaster_t *sm = &s->speedmasters[s->n_speedmasters];
    memset(sm, 0, sizeof *sm);
    sm->id = id;
    snprintf(sm->name, sizeof sm->name, "%.47s",
             name && name[0] ? name : "Speed");
    /* leaf contract MIN 0: NaN/negative → 0 (= paused), cap 1000 bpm. */
    if (!(bpm >= 0.0f)) bpm = 0.0f;
    if (bpm > 1000.0f) bpm = 1000.0f;
    sm->bpm = bpm;
    return s->speedmasters[s->n_speedmasters++].id;
}

int dmx_show_delete_speedmaster(dmx_show_t *s, dmx_id_t id)
{
    int i = find_speedmaster(s, id);
    if (i < 0) return fail_i(s, "speedmaster: not found");
    for (int k = i; k < s->n_speedmasters - 1; k++) s->speedmasters[k] = s->speedmasters[k + 1];
    s->n_speedmasters--;
    return 0;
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
    fixture_t *f = &s->fixtures[s->n_fixtures++];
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
    /* Replace an existing entry for this channel (same semantics as the
       programmer and cue setters) instead of appending duplicates. */
    for (int i = 0; i < p->n_vals; i++) {
        preset_val_t *v = &p->vals[i];
        if (v->fixture_id == fixture_id && v->sub_id == sub_id &&
            v->channel_type == channel_type_id) {
            v->value = value;
            return 0;
        }
    }
    ROOM(fail_i, s, "preset_add_value", p->vals, p->cap_vals, p->n_vals, CAP_PRESET_VALS);
    preset_val_t *v = &p->vals[p->n_vals++];
    v->fixture_id = fixture_id; v->sub_id = sub_id;
    v->channel_type = channel_type_id; v->value = value;
    return 0;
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
    /* Replace an existing entry for this channel instead of appending a
       duplicate (same semantics as the programmer): the compiled graph
       applies entries in order (last wins), but readback — the manifest,
       leaf pushes — would otherwise accumulate duplicates towards the
       CAP_CUE_ENTRIES cap. */
    for (int i = 0; i < c->n_entries; i++) {
        cue_entry_t *e = &c->entries[i];
        if (e->fixture_id == fixture_id && e->sub_id == sub_id &&
            e->channel_type == channel_type_id) {
            e->value = value;
            return 0;
        }
    }
    ROOM(fail_i, s, "cue_set", c->entries, c->cap_entries, c->n_entries, CAP_CUE_ENTRIES);
    cue_entry_t *e = &c->entries[c->n_entries++];
    e->fixture_id = fixture_id; e->sub_id = sub_id;
    e->channel_type = channel_type_id; e->value = value;
    return 0;
}

/* ── effects ──────────────────────────────────────────────────────── */
dmx_id_t dmx_show_add_effect(dmx_show_t *s, dmx_id_t id, const char *name,
                             float speed_hz, float size)
{
    if (!s) return DMX_ID_NONE;
    if (id == DMX_ID_NONE) return fail(s, "effect: id 0 invalid");
    if (find_effect(s, id) >= 0) return fail(s, "effect: duplicate id");
    ROOM(fail, s, "effect", s->effects, s->cap_effects, s->n_effects, CAP_EFFECTS);
    effect_t *e = &s->effects[s->n_effects++];
    e->id = id; e->speed_hz = speed_hz; e->size = size;
    snprintf(e->name, sizeof(e->name), "%s", name ? name : "");
    return id;
}

int dmx_show_effect_add_row(dmx_show_t *s, dmx_id_t eff_id,
                            dmx_id_t group_id,
                            const dmx_effect_row_desc_t *desc,
                            int buddying, int wings, float offset)
{
    if (!s || !desc) return -1;
    int ei = find_effect(s, eff_id);
    if (ei < 0) return fail_i(s, "effect_add_row: unknown effect");
    if (find_group(s, group_id) < 0) return fail_i(s, "effect_add_row: unknown group");
    effect_t *e = &s->effects[ei];
    ROOM(fail_i, s, "effect_add_row", e->rows, e->cap_rows, e->n_rows, CAP_EFF_ROWS);
    eff_row_t *r = &e->rows[e->n_rows++];
    r->channel_type = desc->channel_type_id; r->curve_id = desc->curve_id;
    r->curve_origin = desc->curve_origin; r->rate_hz = desc->rate_hz;
    r->size = desc->size; r->mode = desc->mode; r->direction = desc->direction;
    r->swing = desc->swing; r->seed = desc->seed; r->width = desc->width;
    r->master_id = desc->master_id;
    r->group_id = group_id;
    r->buddying = buddying; r->wings = wings; r->offset = offset;
    return 0;
}

/* ── programmer (show-side state; applied on next compile) ──────────── */
int dmx_show_programmer_set(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                            dmx_id_t channel_type_id, float value,
                            dmx_id_t preset_id)
{
    if (!s) return -1;
    if (preset_id != DMX_ID_NONE) {
        int pi = find_preset(s, preset_id);
        if (pi < 0) return fail_i(s, "prog_set: unknown preset");
        preset_t *p = &s->presets[pi];
        for (int i = 0; i < p->n_vals; i++) {
            ROOM(fail_i, s, "prog", s->prog, s->cap_prog, s->n_prog, CAP_PROG);
            prog_entry_t *pe = &s->prog[s->n_prog++];
            pe->fixture_id = (p->vals[i].fixture_id ? p->vals[i].fixture_id : fixture_id);
            pe->sub_id = p->vals[i].sub_id;
            pe->channel_type = p->vals[i].channel_type;
            pe->value = p->vals[i].value;
        }
        return 0;
    }
    /* Replace an existing entry for this channel instead of appending a
       duplicate: the engine applies prog entries in order (last wins),
       but readback (leaf pushes, runtime JSON) would otherwise return
       the FIRST value ever written — e.g. a console fader that first
       touched 0.01 would echo 0.01 forever. */
    for (int i = 0; i < s->n_prog; i++) {
        prog_entry_t *pe = &s->prog[i];
        if (pe->fixture_id == fixture_id && pe->sub_id == sub_id &&
            pe->channel_type == channel_type_id) {
            pe->value = value;
            return 0;
        }
    }
    ROOM(fail_i, s, "prog", s->prog, s->cap_prog, s->n_prog, CAP_PROG);
    prog_entry_t *pe = &s->prog[s->n_prog++];
    pe->fixture_id = fixture_id; pe->sub_id = sub_id;
    pe->channel_type = channel_type_id; pe->value = value;
    return 0;
}

void dmx_show_programmer_clear(dmx_show_t *s)
{ if (s) s->n_prog = 0; }

void dmx_show_programmer_release(dmx_show_t *s, dmx_id_t fixture_id, int sub_id,
                                 dmx_id_t channel_type_id)
{
    if (!s) return;
    int w = 0;
    for (int i = 0; i < s->n_prog; i++) {
        prog_entry_t *pe = &s->prog[i];
        if (pe->fixture_id == fixture_id && pe->sub_id == sub_id &&
            pe->channel_type == channel_type_id) continue;
        if (w != i) s->prog[w] = *pe;
        w++;
    }
    s->n_prog = w;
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
    uint64_t follow_at_us;  /* engine clock for auto-follow; ~0 = none */
} cl_slot_t;

typedef struct {
    dmx_id_t show_id;
    dmxe_buf_t size_buf;    /* live amplitude (0 = stopped)     */
    dmxe_buf_t lfo_params;  /* live LFO param block: [rate, offset, origin,
                               start_us(2), bounce, swing, seed, width] */
    float     row_size;     /* live per-row amplitude (pre-multiply) */
    float     rate_sign;    /* +1 / -1: direction folded into stored rate */
    dmx_id_t  master_id;    /* speedmaster binding (0 = local rate)   */
    int      n_idx;
    dmxe_buf_t idx_buf;     /* float indices into `out` arena    */
} row_live_t;

typedef struct {
    dmx_id_t show_id;
    int      row0;
    int      n_rows;
    float    eff_size;      /* live effect master size (0 = stopped) */
} eff_live_t;

/* One active group master: a live 1-float scalar (0 = off, 1 = unity)
   scaling the output of every attribute whose fixture is in that group.
   MAX_MASTERS caps how many non-empty groups get a wired master. */
typedef struct {
    dmx_id_t  group_id;
    dmxe_buf_t buf;
} master_t;
#define MAX_MASTERS 32

struct dmx_show_engine_s {
    const dmx_show_t *src;       /* back-pointer for live goto */
    dmxe_engine_t *eng;
    uint32_t arena_estimate;     /* initial arena sizing (floats) from
                                    compile; capacity > this means the
                                    estimate drifted and the engine grew
                                    (todo/24). Read via
                                    dmx_show_arena_estimate(). */
    int      n_attrs;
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
    int      n_effs;
    /* Auto-follow events produced by the last dmx_show_tick (drained by
       the server so it can push /cuelists/{id}/current state leaves). */
    dmx_id_t follow_ids[DMXE_MAX_CLISTS];
    float    follow_cues[DMXE_MAX_CLISTS];
    int      n_follow;
    /* compile scratch, sized to the show (never on the stack: a small
       target's task stack is a few KB), freed with the engine */
    uint8_t *scratch_set;         /* [n_fixtures] fixture-in-group flags */
    int     *scratch_sel;         /* [n_sel] a group's attrs */
    int      n_sel;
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

static int find_attr(dmx_show_engine_t *se, dmx_id_t fix, int sub, dmx_id_t ct)
{
    for (int i = 0; i < se->n_attrs; i++)
        if (se->attrs[i].fixture_id == fix &&
            se->attrs[i].sub_id == sub &&
            se->attrs[i].channel_type == ct) return i;
    return -1;
}

/* resolve a group → ordered, deduped attrs that drive `channel_type` in
   the selected fixtures' root subfixture (sub 0). */
static int resolve_group_attrs(dmx_show_t *s, dmx_show_engine_t *se,
                               dmx_id_t group_id, dmx_id_t channel_type,
                               int *out, int cap)
{
    int gi = find_group(s, group_id);
    if (gi < 0) return 0;
    group_t *g = &s->groups[gi];
    uint8_t *in_set = se->scratch_set;
    memset(in_set, 0, (size_t)(s->n_fixtures ? s->n_fixtures : 1));
    for (int li = 0; li < g->n_lines; li++) {
        group_line_t *l = &g->lines[li];
        if (l->target == DMX_SEL_FIXTURE) {
            int from = find_fix(s, l->from);
            int to   = l->thru ? find_fix(s, l->to) : from;
            if (from < 0 || to < 0) continue;
            int lo = from < to ? from : to;
            int hi = from < to ? to : from;
            for (int k = lo; k <= hi; k++) in_set[k] = l->plus ? 1 : 0;
        } else {               /* group of groups (depth 1) */
            int sgi = find_group(s, l->from);
            if (sgi < 0) continue;
            group_t *sg = &s->groups[sgi];
            for (int sl = 0; sl < sg->n_lines; sl++) {
                if (sg->lines[sl].target != DMX_SEL_FIXTURE) continue;
                int f = find_fix(s, sg->lines[sl].from);
                if (f < 0) continue;
                in_set[f] = l->plus ? 1 : 0;
            }
        }
    }
    int n = 0;
    for (int fi = 0; fi < s->n_fixtures && n < cap; fi++) {
        if (!in_set[fi]) continue;
        fixture_t *fx = &s->fixtures[fi];
        for (int ai = 0; ai < se->n_attrs; ai++) {
            if (se->attrs[ai].fixture_id == fx->id &&
                se->attrs[ai].channel_type == channel_type &&
                se->attrs[ai].sub_id == 0) { out[n++] = ai; break; }
        }
    }
    return n;
}

/* resolve a group → the dense fixture indices it selects (all fixtures,
   regardless of channel_type). Marks `in_set` (dense fixture index → 1). */
static void resolve_group_fixtures(dmx_show_t *s, group_t *g, uint8_t *in_set)
{
    for (int li = 0; li < g->n_lines; li++) {
        group_line_t *l = &g->lines[li];
        if (l->target == DMX_SEL_FIXTURE) {
            int from = find_fix(s, l->from);
            int to   = l->thru ? find_fix(s, l->to) : from;
            if (from < 0 || to < 0) continue;
            int lo = from < to ? from : to;
            int hi = from < to ? to : from;
            for (int k = lo; k <= hi; k++) in_set[k] = l->plus ? 1 : 0;
        } else {               /* group of groups (depth 1) */
            int sgi = find_group(s, l->from);
            if (sgi < 0) continue;
            group_t *sg = &s->groups[sgi];
            for (int sl = 0; sl < sg->n_lines; sl++) {
                if (sg->lines[sl].target != DMX_SEL_FIXTURE) continue;
                int f = find_fix(s, sg->lines[sl].from);
                if (f < 0) continue;
                in_set[f] = l->plus ? 1 : 0;
            }
        }
    }
}

/* Public group → fixture-id resolver (same semantics as the compiler's
   resolve_group_fixtures above). The operator console calls this via the
   wasm mirror instead of re-deriving selection rules in JS. */
int dmx_show_group_fixture_ids(const dmx_show_t *s, dmx_id_t group_id,
                               dmx_id_t *out_ids, int cap)
{
    if (!s || !out_ids || cap <= 0) return 0;
    int gi = find_group(s, group_id);
    if (gi < 0) return 0;
    uint8_t *in_set = (uint8_t *)calloc((size_t)(s->n_fixtures ? s->n_fixtures : 1), 1);
    if (!in_set) return 0;
    resolve_group_fixtures((dmx_show_t *)s, (group_t *)&s->groups[gi], in_set);
    int n = 0;
    for (int fi = 0; fi < s->n_fixtures && n < cap; fi++)
        if (in_set[fi]) out_ids[n++] = s->fixtures[fi].id;
    free(in_set);
    return n;
}

/* mark attrs touched by any cue of this cuelist (union of cue entries). */
static void load_union_attrs(dmx_show_t *s, dmx_show_engine_t *se,
                             cuelist_t *cl, uint8_t *touched)
{
    (void)s;
    for (int qi = 0; qi < cl->n_cues; qi++)
        for (int ei = 0; ei < cl->cues[qi].n_entries; ei++) {
            cue_entry_t *e = &cl->cues[qi].entries[ei];
            int ai = find_attr(se, e->fixture_id, e->sub_id, e->channel_type);
            if (ai >= 0) touched[ai] = 1;
        }
}

/* fill a target buffer with the cue's values (transparent → default). */
static void fill_to_buf(dmx_show_engine_t *se, cue_t *c,
                        const uint8_t *touched, float *to_buf)
{
    for (int i = 0; i < se->n_attrs; i++) {
        if (!touched[i]) continue;
        float v = se->default_vals[i];
        if (c) {
            for (int ei = 0; ei < c->n_entries; ei++) {
                cue_entry_t *e = &c->entries[ei];
                if (e->fixture_id == se->attrs[i].fixture_id &&
                    e->sub_id == se->attrs[i].sub_id &&
                    e->channel_type == se->attrs[i].channel_type) {
                    if (e->value >= 0.0f) v = e->value;
                }
            }
        }
        to_buf[i] = v;
    }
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
    se->scratch_set = (uint8_t *)calloc((size_t)(s->n_fixtures ? s->n_fixtures : 1), 1);
    se->n_sel = max_attrs < CAP_EFF_SEL ? (max_attrs ? max_attrs : 1) : CAP_EFF_SEL;
    se->scratch_sel = (int *)malloc((size_t)se->n_sel * sizeof(int));
    if (!se->attrs || !se->default_vals || !se->scratch_set || !se->scratch_sel) {
        dmx_show_engine_destroy(se);
        set_err(s, "compile: oom"); return NULL;
    }
    for (int fi = 0; fi < s->n_fixtures; fi++) {
        fixture_t *fx = &s->fixtures[fi];
        int ft_i = find_ft(s, fx->ft_id);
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
         effect rows     lfo params + size + idx/g/l/sl over k_row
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
        for (int ei = 0; ei < s->n_effects; ei++)
            for (int ri = 0; ri < s->effects[ei].n_rows; ri++) {
                int k = resolve_group_attrs(s, se,
                                            s->effects[ei].rows[ri].group_id,
                                            s->effects[ei].rows[ri].channel_type,
                                            sel, se->n_sel);
                if (k > 0)
                    est += SHOW_PAD(9) + SHOW_PAD(1)
                         + 4u * SHOW_PAD((uint32_t)k);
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
       fixture is in the group is scaled by it (product over all its
       groups), applied just before the grand master / quantize (pass 7). */
    se->attr_masks = (uint32_t *)calloc((size_t)N, sizeof(uint32_t));
    se->masters = (master_t *)calloc((size_t)(s->n_groups ? s->n_groups : 1),
                                     sizeof(master_t));
    uint8_t *gset = (uint8_t *)calloc((size_t)(s->n_fixtures ? s->n_fixtures : 1), 1);
    for (int gi = 0; gi < s->n_groups && se->n_masters < MAX_MASTERS; gi++) {
        group_t *g = &s->groups[gi];
        memset(gset, 0, (size_t)(s->n_fixtures ? s->n_fixtures : 1));
        resolve_group_fixtures(s, g, gset);
        int any = 0;
        for (int f = 0; f < s->n_fixtures; f++) if (gset[f]) { any = 1; break; }
        if (!any) continue;
        dmxe_buf_t mb = dmxe_buf_alloc(e, 1);
        if (mb == DMXE_INVALID_BUF)
            { free(gset); COMPILE_FAIL("compile: arena exhausted (group master)"); }
        dmxe_buf_fill(e, mb, 1.0f, 1);
        int mi = se->n_masters++;
        se->masters[mi].group_id = g->id;
        se->masters[mi].buf = mb;
        for (int f = 0; f < s->n_fixtures; f++) {
            if (!gset[f]) continue;
            dmx_id_t fid = s->fixtures[f].id;
            for (int i = 0; i < N; i++)
                if (se->attrs[i].fixture_id == fid)
                    se->attr_masks[i] |= (uint32_t)(1u << mi);
        }
    }
    free(gset);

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
       a single full-width override AFTER effects and BEFORE grand master
       (pass 7).  Both buffers are plain arena memory the server/mirror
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

    /* ── pass 6: effects (relative gather/lfo/scale/add/scatter) ── */
    for (int ei = 0; ei < s->n_effects; ei++) {
        effect_t *eff = &s->effects[ei];
        eff_live_t *el = &se->effs[se->n_effs++];
        el->show_id = eff->id; el->row0 = se->n_rows; el->n_rows = 0;
        el->eff_size = eff->size;
        for (int ri = 0; ri < eff->n_rows; ri++) {
            eff_row_t *r = &eff->rows[ri];
            int *sel = se->scratch_sel;
            int k = resolve_group_attrs(s, se, r->group_id, r->channel_type,
                                        sel, se->n_sel);
            if (k <= 0) continue;
            if (se->n_rows >= CAP_EFF_ROWS)
                COMPILE_FAIL("compile: effect row cap exceeded");
            row_live_t *rl = &se->rows[se->n_rows++];
            el->n_rows++;
            rl->show_id = eff->id; rl->n_idx = k;
            rl->row_size = r->size;
            rl->rate_sign = (r->direction == DMX_EFF_BACKWARD) ? -1.0f : 1.0f;
            /* speedmaster binding: a bound row's rate comes from the
               master's bpm (bpm/60 · direction sign) instead of the row's
               local rate_hz. Unknown id (deleted master) → local rate. */
            rl->master_id = 0;
            float base_rate = r->rate_hz;
            if (r->master_id > 0) {
                int mi = find_speedmaster(s, r->master_id);
                if (mi >= 0) { rl->master_id = r->master_id; base_rate = s->speedmasters[mi].bpm * (1.0f / 60.0f); }
            }
            /* allocate the whole row first, THEN take raw pointers — a
               growth-triggering alloc invalidates earlier arena
               pointers (todo/24). */
            rl->lfo_params = dmxe_buf_alloc(e, 9);
            rl->size_buf = dmxe_buf_alloc(e, 1);
            rl->idx_buf = dmxe_buf_alloc(e, (uint32_t)k);
            dmxe_buf_t g  = dmxe_buf_alloc(e, (uint32_t)k);
            dmxe_buf_t l  = dmxe_buf_alloc(e, (uint32_t)k);
            dmxe_buf_t sl = dmxe_buf_alloc(e, (uint32_t)k);
            if (rl->lfo_params==DMXE_INVALID_BUF || rl->size_buf==DMXE_INVALID_BUF ||
                rl->idx_buf==DMXE_INVALID_BUF || g==DMXE_INVALID_BUF ||
                l==DMXE_INVALID_BUF || sl==DMXE_INVALID_BUF)
                COMPILE_FAIL("compile: arena exhausted (effect row)");
            float *ix = dmxe_buf_ptr(e, rl->idx_buf);
            for (int j = 0; j < k; j++)
                ix[j] = (float)sel[j];   /* relative offsets into `out` arena */
            dmxe_buf_fill(e, rl->size_buf, r->size * eff->size, 1);
            float rate = base_rate;
            if (r->direction == DMX_EFF_BACKWARD) rate = -rate;
            dmxe_node_gather (e, g, se->out, rl->idx_buf, (uint32_t)k);
            /* LFO reads its param block (rate/offset/origin/bounce) from the
               arena every tick, so the host can rewrite them live without a
               recompile. Direction sign is folded into the stored rate;
               BOUNCE reflects the phase each cycle (0→1→0). */
            dmxe_node_lfo_buf (e, l, (uint32_t)k, r->curve_id, rate,
                              r->offset, r->curve_origin,
                              (r->direction == DMX_EFF_BOUNCE) ? 1 : 0,
                              r->swing, r->seed, r->width,
                              rl->lfo_params);
            dmxe_node_scale  (e, sl, l, rl->size_buf, (uint32_t)k);
            dmxe_node_add    (e, g, g, sl, (uint32_t)k);
            dmxe_node_scatter(e, se->out, g, rl->idx_buf, (uint32_t)k);
        }
    }

    /* programmer LTP override: out[i] = prog_val[i] where prog_cov[i] */
    dmxe_node_prog_override(e, se->out, se->prog_cov, se->prog_val, (uint32_t)N);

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
    return se;
}

void dmx_show_engine_destroy(dmx_show_engine_t *se)
{
    if (!se) return;
    for (int i = 0; i < se->n_cls; i++) free(se->cls[i].touched);
    if (se->eng) dmxe_engine_destroy(se->eng);
    free(se->attrs);
    free(se->default_vals);
    free(se->universes);
    free(se->uni_wire_off);
    free(se->masters);
    free(se->attr_masks);
    free(se->scratch_set);
    free(se->scratch_sel);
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

/* Load cue index `qi` as the target and crossfade to it; reschedule follow. */
static void fire_cue_index(dmx_show_engine_t *se, cl_slot_t *slot, int qi)
{
    cuelist_t *cl = &((dmx_show_t *)se->src)->cuelists[slot->show_index];
    if (qi < 0 || qi >= cl->n_cues) return;
    slot->current_cue = qi;
    fill_to_buf(se, &cl->cues[qi], slot->touched, dmxe_buf_ptr(se->eng, slot->to_buf));
    snapshot_go(se, slot, (uint32_t)(cl->cues[qi].fade_sec * 1e6));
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
    slot->current_cue = -1;   /* released: no active cue to report */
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

/* Find the live row handle for (eff_id, row_idx) or NULL. */
static row_live_t *eff_row_live(dmx_show_engine_t *se, dmx_id_t eff_id, int row_idx)
{
    if (!se) return NULL;
    for (int i = 0; i < se->n_effs; i++) {
        if (se->effs[i].show_id != eff_id) continue;
        if (row_idx < 0 || row_idx >= se->effs[i].n_rows) return NULL;
        return &se->rows[se->effs[i].row0 + row_idx];
    }
    return NULL;
}

/* Rewrite one row's amplitude buffer = row_size * eff_size. The compiled
   graph reads size_buf every tick, so this takes effect immediately. */
static void write_row_size_buf(dmx_show_engine_t *se, eff_live_t *el, int r)
{
    row_live_t *rl = &se->rows[el->row0 + r];
    dmxe_buf_fill(se->eng, rl->size_buf, rl->row_size * el->eff_size, 1);
}

void dmx_show_effect_size(dmx_show_engine_t *se, dmx_id_t eff_id, float size)
{
    if (!se) return;
    for (int i = 0; i < se->n_effs; i++) {
        if (se->effs[i].show_id != eff_id) continue;
        se->effs[i].eff_size = size;
        for (int r = 0; r < se->effs[i].n_rows; r++)
            write_row_size_buf(se, &se->effs[i], r);
    }
}

/* Effect-row live controls — each rewrites the LFO param block (or size
   buffer) the compiled graph re-reads every tick. No recompile. */

/* Per-row rate (Hz). Direction sign is folded in (matches compile). */
void dmx_show_effect_row_rate(dmx_show_engine_t *se, dmx_id_t eff_id,
                              int row_idx, float rate_hz)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[0] = rate_hz * rl->rate_sign;
}

/* Per-row curve origin (baseline the LFO oscillates around). */
void dmx_show_effect_row_origin(dmx_show_engine_t *se, dmx_id_t eff_id,
                                int row_idx, float origin)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[2] = origin;
}

/* Per-row phase offset (spread across the selection, 0..1). */
void dmx_show_effect_row_offset(dmx_show_engine_t *se, dmx_id_t eff_id,
                                int row_idx, float offset)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[1] = offset;
}

/* Per-row amplitude (the size multiplier under the effect master). */
void dmx_show_effect_row_size(dmx_show_engine_t *se, dmx_id_t eff_id,
                              int row_idx, float size)
{
    if (!se) return;
    for (int i = 0; i < se->n_effs; i++) {
        if (se->effs[i].show_id != eff_id) continue;
        if (row_idx < 0 || row_idx >= se->effs[i].n_rows) return;
        se->rows[se->effs[i].row0 + row_idx].row_size = size;
        write_row_size_buf(se, &se->effs[i], row_idx);
        return;
    }
}

/* Per-row swing (asymmetric attack). Clamped like the leaf contract so a
   1.0 write can't divide by (1 - swing) = 0 inside the kernel. */
void dmx_show_effect_row_swing(dmx_show_engine_t *se, dmx_id_t eff_id,
                               int row_idx, float swing)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    if (!(swing > 0.0f) || swing >= 1.0f) swing = 0.0f;   /* NaN/≥1 → off */
    if (swing > 0.95f) swing = 0.95f;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[6] = swing;
}

/* Per-row seed for the procedural random/noise forms (0..1). */
void dmx_show_effect_row_seed(dmx_show_engine_t *se, dmx_id_t eff_id,
                              int row_idx, float seed)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    if (!(seed > 0.0f)) seed = 0.0f;                      /* NaN/neg → 0 */
    if (seed > 1.0f) seed = 1.0f;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[7] = seed;
}

/* Per-row square_pwm duty cycle (0..1, 0.5 = even). Clamped like the leaf
   contract (CLIPMODE both); NaN/negative writes fall back to the neutral
   0.5 rather than latching the output low. */
void dmx_show_effect_row_width(dmx_show_engine_t *se, dmx_id_t eff_id,
                               int row_idx, float width)
{
    if (!se || !se->eng) return;
    row_live_t *rl = eff_row_live(se, eff_id, row_idx);
    if (!rl || rl->lfo_params == DMXE_INVALID_BUF) return;
    if (!(width >= 0.0f)) width = 0.5f;                   /* NaN/neg → even */
    if (width > 1.0f) width = 1.0f;
    float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
    if (p) p[8] = width;
}

/* Live speedmaster bpm: retarget every compiled row bound to `sm_id`.
   Same clamp as the model (0 pauses, 1000 cap); NaN/neg → 0. */
void dmx_show_speedmaster_bpm(dmx_show_engine_t *se, dmx_id_t sm_id, float bpm)
{
    if (!se || !se->eng || sm_id <= 0) return;
    if (!(bpm >= 0.0f)) bpm = 0.0f;
    if (bpm > 1000.0f) bpm = 1000.0f;
    float r = bpm * (1.0f / 60.0f);
    for (int i = 0; i < se->n_rows; i++) {
        row_live_t *rl = &se->rows[i];
        if (rl->master_id != sm_id || rl->lfo_params == DMXE_INVALID_BUF) continue;
        float *p = dmxe_buf_ptr(se->eng, rl->lfo_params);
        if (p) p[0] = r * rl->rate_sign;
    }
}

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
    slot->current_cue = qi;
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

float dmx_show_engine_effect_size(const dmx_show_engine_t *se, dmx_id_t eff_id)
{
    if (!se) return 0.0f;
    for (int i = 0; i < se->n_effs; i++) {
        if (se->effs[i].show_id != eff_id) continue;
        /* The MASTER amplitude — the same value dmx_show_effect_size()
           writes, so a leaf read-back is the inverse of its write (row
           buffers hold row_size × eff_size products). */
        return se->effs[i].eff_size;
    }
    return 0.0f;
}

/* ── live-state preservation across recompiles ────────────────────────
   The snap struct itself lives in dmx_show_internal.h: the server layer
   (osc_proto.c, show_json.c) also reads it — capture/restore is the
   model's readback contract, the JSON writer formats it. */

dmx_show_runtime_snap_t *dmx_show_runtime_capture(const dmx_show_engine_t *se)
{
    if (!se || !se->eng || !se->src) return NULL;
    const dmx_show_t *s = se->src;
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
        if (slot->current_cue >= 0 && slot->show_index >= 0 &&
            slot->current_cue < s->cuelists[slot->show_index].n_cues &&
            dmxe_cuelist_playing(se->eng, slot->cl_id)) {
            cue = s->cuelists[slot->show_index].cues[slot->current_cue].cue_id;
        }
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
    /* Effect master sizes (the live amplitude multiplier; per-row sizes
       live in the model and survive a recompile on their own). */
    for (int i = 0; i < se->n_effs; i++) {
        const eff_live_t *e = &se->effs[i];
        if (e->n_rows <= 0) continue;
        dmx_show_snap_eff_t *ne =
            (dmx_show_snap_eff_t *)realloc(snap->effs, (size_t)(snap->n_effs + 1) * sizeof(*snap->effs));
        if (!ne) { dmx_show_runtime_snap_free(snap); return NULL; }
        snap->effs = ne;
        snap->effs[snap->n_effs].id = e->show_id;
        snap->effs[snap->n_effs].size = e->eff_size;
        snap->n_effs++;
    }
    return snap;
}

void dmx_show_runtime_restore(dmx_show_engine_t *se, const dmx_show_runtime_snap_t *snap)
{
    if (!se || !snap) return;
    /* Re-apply levels + snap active cues first (the snap's ~1 us fade
       then completes during the clock restore below), then effect sizes,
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
        dmx_show_effect_size(se, snap->effs[i].id, snap->effs[i].size);
    uint64_t t0 = dmx_show_time_us(se);
    if (snap->time_us > t0) dmx_show_tick(se, snap->time_us - t0);
}

void dmx_show_runtime_snap_free(dmx_show_runtime_snap_t *snap)
{
    if (!snap) return;
    free(snap->cls);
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
static int cue_entry_idx(cue_t *c, dmx_id_t fix, int sub, dmx_id_t ct)
{
    for (int i = 0; i < c->n_entries; i++)
        if (c->entries[i].fixture_id == fix && c->entries[i].sub_id == sub &&
            c->entries[i].channel_type == ct) return i;
    return -1;
}
int dmx_show_cue_del_entry(dmx_show_t *s, dmx_id_t cl_id, float cue_id,
                           dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id)
{
    if (!s) return -1;
    int ci = find_cuelist(s, cl_id); if (ci < 0) return fail_i(s, "cue_del_entry: unknown cuelist");
    int qi = find_cue(&s->cuelists[ci], cue_id);
    if (qi < 0) return fail_i(s, "cue_del_entry: unknown cue");
    cue_t *c = &s->cuelists[ci].cues[qi];
    int ei = cue_entry_idx(c, fixture_id, sub_id, channel_type_id);
    if (ei < 0) return fail_i(s, "cue_del_entry: no such entry");
    drop_at(c->entries, &c->n_entries, ei, sizeof *c->entries);
    return 0;
}
int dmx_show_preset_del_value(dmx_show_t *s, dmx_id_t preset_id,
                              dmx_id_t fixture_id, int sub_id, dmx_id_t channel_type_id)
{
    if (!s) return -1;
    int pi = find_preset(s, preset_id); if (pi < 0) return fail_i(s, "preset_del_value: unknown preset");
    preset_t *p = &s->presets[pi];
    for (int i = 0; i < p->n_vals; i++) {
        if (p->vals[i].fixture_id == fixture_id && p->vals[i].sub_id == sub_id &&
            p->vals[i].channel_type == channel_type_id) {
            drop_at(p->vals, &p->n_vals, i, sizeof *p->vals);
            return 0;
        }
    }
    return fail_i(s, "preset_del_value: no such value");
}
