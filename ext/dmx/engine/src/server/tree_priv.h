#ifndef DMX_SERVER_TREE_PRIV_H
#define DMX_SERVER_TREE_PRIV_H

/*
 * tree_priv.h — internal shared types for the tree apply layer.
 *
 * Split across:
 *   tree_enums.c   enum ↔ string tables
 *   tree_addr.c    path parse
 *   tree_leaf.c    apply / delete leaf ops
 *   tree_proto.c   ctx lifecycle, compile policy, masters, timecode, follow
 *
 * Hosts include it too when they read the show model directly.
 */

#include "tree.h"
#include "dmx_show_internal.h"
#include "tc_clock.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { dmx_id_t group_id; float level; } tree_master_t;

/* Timecode scheduler cursor: per armed cuelist, the index of the next cue
   to fire and the chained timing base P (see tree_proto.c). Reset on
   re-jam / model change / clock restart. */
typedef struct { dmx_id_t cl_id; int next; double pbase; } tc_cursor_t;

/* ── context ───────────────────────────────────────────────────────── */
struct tree_ctx {
    dmx_show_t        *show;
    dmx_show_engine_t *engine;
    int                dirty;
    int                revision;
    dmx_show_runtime_snap_t *runtime_snap; /* live state captured before the engine is destroyed */
    int                compile_policy;      /* ms; 0 eager, -1 manual, >0 debounce */
    int64_t            compile_at_us;       /* monotonic µs, -1 none */
    int64_t            now_us;
    int                compile_now;         /* eager compile pending */
    float              last_gm;             /* operator GM fader position */
    int                blackout;            /* 1 = output GM forced to 0 */
    tree_master_t      group_master[CAP_GROUPS];  /* per-group master faders */
    int                n_group_master;

    /* timecode clock + scheduler: runtime state like last_gm — survives
       recompiles, resets with the show. */
    tc_clock_t         tc;
    tc_cursor_t        tc_cursor[CAP_CUELISTS];
    int                n_tc_cursor;
    int                tc_sched_rev;     /* revision the cursors were built against */
    int                tc_was_running;   /* previous tick's running flag */

    tree_current_fn    on_current;
    tree_compiled_fn   on_compiled;
    void              *cb_opaque;
};

/* Apply the GM (or 0 while blacked out) to the engine. */
static inline void tree_apply_gm(tree_ctx_t *ctx)
{
    if (!ctx || !ctx->engine) return;
    dmx_show_grand_master(ctx->engine, ctx->blackout ? 0.0f : ctx->last_gm);
}

/* Get (creating at 1.0) the stored level for group `gid`'s master fader. */
static inline float *tree_group_master(tree_ctx_t *ctx, dmx_id_t gid)
{
    if (!ctx) return NULL;
    for (int i = 0; i < ctx->n_group_master; i++)
        if (ctx->group_master[i].group_id == gid)
            return &ctx->group_master[i].level;
    if (ctx->n_group_master >= CAP_GROUPS) return NULL;
    ctx->group_master[ctx->n_group_master].group_id = gid;
    ctx->group_master[ctx->n_group_master].level = 1.0f;
    return &ctx->group_master[ctx->n_group_master++].level;
}

/* Reapply every master (GM/blackout + per-group) to the current engine —
   after every recompile, and on any live master write. */
static inline void tree_apply_masters(tree_ctx_t *ctx)
{
    if (!ctx || !ctx->engine) return;
    tree_apply_gm(ctx);
    for (int i = 0; i < ctx->n_group_master; i++)
        dmx_show_group_master(ctx->engine, ctx->group_master[i].group_id,
                              ctx->group_master[i].level);
}

/* ── bookkeeping (tree_proto.c) ─────────────────────────────────────
   struct_dirty: a structural edit — destroy the engine (capturing the
   runtime first) and schedule a recompile. mark_dirty: a model edit the
   compiled engine does not read (names, metadata) — revision only. */
void struct_dirty(tree_ctx_t *ctx);
void tree_mark_dirty(tree_ctx_t *ctx);
/* Fire cuelist `cl_id` into cue `cue_id`. `report` = tell the host (the
   engine moved by itself: timecode); a host write is not reported. */
int  tree_cuelist_goto(tree_ctx_t *ctx, dmx_id_t cl_id, float cue_id, int report);

/* ── object creation (shared by every leaf writer) ──────────────────
   A missing object is created with the model defaults, THEN the written
   leaf overwrites its field. These helpers are the ONE place those
   defaults live; each marks the ctx dirty when it creates. */
static inline int tree_ensure_family(tree_ctx_t *ctx, dmx_id_t id,
                                     char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int fi = find_fam(S, id);
    if (fi >= 0) return fi;
    if (dmx_show_add_family(S, id, "", DMX_BLEND_HTP, 1) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add family failed"); return -1; }
    struct_dirty(ctx);
    return find_fam(S, id);
}
static inline int tree_ensure_channel_type(tree_ctx_t *ctx, dmx_id_t id, dmx_id_t family,
                                           char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int ci = find_chtype(S, id);
    if (ci >= 0) return ci;
    if (family == DMX_ID_NONE)
        { snprintf(err, errcap, "channel type %lld: create requires family first", (long long)id); return -1; }
    if (find_fam(S, family) < 0)
        { snprintf(err, errcap, "unknown family %lld", (long long)family); return -1; }
    if (dmx_show_add_channel_type(S, id, family, "", DMX_BLEND_HTP, 1, 0.0f) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add channel type failed"); return -1; }
    struct_dirty(ctx);
    return find_chtype(S, id);
}
static inline int tree_ensure_fixture_type(tree_ctx_t *ctx, dmx_id_t id,
                                           char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int fi = find_ft(S, id);
    if (fi >= 0) return fi;
    if (dmx_show_add_fixture_type(S, id, "") == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add fixture type failed"); return -1; }
    struct_dirty(ctx);
    return find_ft(S, id);
}
static inline int tree_ensure_fixture(tree_ctx_t *ctx, dmx_id_t id, dmx_id_t ft_ref,
                                      char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int fi = find_fix(S, id);
    if (fi >= 0) return fi;
    if (ft_ref == DMX_ID_NONE)
        { snprintf(err, errcap, "fixture %lld: create requires fixture type first", (long long)id); return -1; }
    if (find_ft(S, ft_ref) < 0)
        { snprintf(err, errcap, "unknown fixture type %lld", (long long)ft_ref); return -1; }
    if (dmx_show_add_fixture(S, id, "", ft_ref, 1, 1) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add fixture failed"); return -1; }
    struct_dirty(ctx);
    return find_fix(S, id);
}
static inline int tree_ensure_group(tree_ctx_t *ctx, dmx_id_t id,
                                    char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int gi = find_group(S, id);
    if (gi >= 0) return gi;
    if (dmx_show_add_group(S, id, "") == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add group failed"); return -1; }
    struct_dirty(ctx);
    return find_group(S, id);
}
static inline int tree_ensure_preset(tree_ctx_t *ctx, dmx_id_t id,
                                     char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int pi = find_preset(S, id);
    if (pi >= 0) return pi;
    if (dmx_show_add_preset(S, id, "", DMX_PRESET_SUBFIXTURE) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add preset failed"); return -1; }
    struct_dirty(ctx);
    return find_preset(S, id);
}
static inline int tree_ensure_cuelist(tree_ctx_t *ctx, dmx_id_t id,
                                      char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int ci = find_cuelist(S, id);
    if (ci >= 0) return ci;
    if (dmx_show_add_cuelist(S, id, "", DMX_CL_NORMAL, DMX_TRACK_NONE, 1.0f, 1.0f) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add cuelist failed"); return -1; }
    struct_dirty(ctx);
    return find_cuelist(S, id);
}
static inline int tree_ensure_effect(tree_ctx_t *ctx, dmx_id_t id,
                                     char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int ei = find_effect(S, id);
    if (ei >= 0) return ei;
    if (dmx_show_add_effect(S, id, "", 1.0f, DMX_ID_NONE, 0.0f) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add effect failed"); return -1; }
    struct_dirty(ctx);
    return find_effect(S, id);
}
/* Interfaces are OUTPUT config — creating one must not touch the compiled
   engine, so unlike the show objects this ensure only marks the model. */
static inline int tree_ensure_iface(tree_ctx_t *ctx, dmx_id_t id,
                                    char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int fi = find_iface(S, id);
    if (fi >= 0) return fi;
    if (dmx_show_interface_add(S, id, "", "artnet", NULL, 0, 0, 0, 0, 1) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add interface failed"); return -1; }
    tree_mark_dirty(ctx);
    return find_iface(S, id);
}
/* Speed masters are rate sources only — like interfaces, creating one must
   not touch the compiled engine (rows rebind on their next compile; the
   `master` leaf write retargets live). */
static inline int tree_ensure_speedmaster(tree_ctx_t *ctx, dmx_id_t id,
                                          char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int mi = find_speedmaster(S, id);
    if (mi >= 0) return mi;
    if (dmx_show_add_speedmaster(S, id, "", 120.0f) == DMX_ID_NONE)
        { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add speed master failed"); return -1; }
    tree_mark_dirty(ctx);
    return find_speedmaster(S, id);
}

/* ── path location ─────────────────────────────────────────────────── */
typedef struct { const char *p; int len; } seg_t;

typedef enum {
    LOC_FAM, LOC_CT, LOC_FT, LOC_FT_CHAN, LOC_FT_GOBO,
    LOC_FIX, LOC_GRP, LOC_GRP_LINE,
    LOC_PRE, LOC_PRE_VAL,
    LOC_CL, LOC_CUE, LOC_CUE_VAL,
    LOC_EFF, LOC_EFF_ROW,
    LOC_SPEEDMASTER,
    LOC_PROG, LOC_PROG_VAL,
    LOC_UNI, LOC_IFACE, LOC_MASTER, LOC_TC
} loc_t;

typedef struct {
    loc_t    loc;
    long long id;        /* primary object id */
    long long id2;       /* fixture id (values) */
    long long slot;      /* slot/line/row index */
    long long sub;       /* subfixture */
    long long universe;  /* channel type (values) */
    double    cue;       /* cue id */
    const char *leaf;    /* leaf segment ("" = object root) */
} tree_loc_t;

/* ── enums (tree_enums.c) ──────────────────────────────────────────── */
const char *blend_str(dmx_blend_t b);
int         blend_parse(const char *s, dmx_blend_t *out);
const char *clmode_str(dmx_cl_mode_t m);
int         clmode_parse(const char *s, dmx_cl_mode_t *out);
const char *track_str(dmx_track_t t);
int         track_parse(const char *s, dmx_track_t *out);
const char *res_str(dmx_res_t r);
int         res_parse(const char *s, dmx_res_t *out);
const char *effmode_str(dmx_eff_mode_t m);
int         effmode_parse(const char *s, dmx_eff_mode_t *out);
const char *effdir_str(dmx_eff_dir_t d);
int         effdir_parse(const char *s, dmx_eff_dir_t *out);
const char *curve_str(uint8_t c);
int         curve_parse(const char *s, uint8_t *out);
const char *sel_str(dmx_sel_target_t t);
int         sel_parse(const char *s, dmx_sel_target_t *out);
const char *scope_str(dmx_preset_scope_t p);
int         scope_parse(const char *s, dmx_preset_scope_t *out);

/* ── addr (tree_addr.c) ────────────────────────────────────────────── */
int  split_addr(const char *addr, seg_t segs[10]);
int  seg_eq(const seg_t *sg, const char *lit);
long long seg_num(const seg_t *sg);
double seg_fnum(const seg_t *sg);
int  parse_loc(const char *addr, tree_loc_t *L);

/* ── leaf (tree_leaf.c) ────────────────────────────────────────────── */
int  apply_leaf(tree_ctx_t *ctx, const tree_loc_t *L, const tree_val_t *a,
                char *err, size_t errcap);
int  do_delete(tree_ctx_t *ctx, const tree_loc_t *L, char *err, size_t errcap);

/* value helpers shared by the leaf appliers */
static inline int need_TF(const tree_val_t *a) { return a->t == TREE_BOOL; }
static inline int is_T(const tree_val_t *a) { return a->t == TREE_BOOL && a->b; }
static inline int is_s(const tree_val_t *a) { return a->t == TREE_STR && a->s; }
static inline int is_i(const tree_val_t *a) { return a->t == TREE_INT; }
static inline int farg(const tree_val_t *a, float *out) {
    if (a->t == TREE_NUM) { *out = (float)a->f; return 0; }
    if (a->t == TREE_INT) { *out = (float)a->i; return 0; }
    return -1;
}

#endif /* DMX_SERVER_TREE_PRIV_H */
