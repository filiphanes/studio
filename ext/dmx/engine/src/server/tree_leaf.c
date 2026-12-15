/* tree_leaf.c — apply / delete leaf operations on the show model. */
#include "tree_priv.h"
#include "artnet.h"

/* Copy a string into a fixed name buffer (clamped to 63 chars) and mark
   the model changed. The `name` leaf is metadata-only (display), so every
   entity's name write is exactly this. Returns 0, or -1 if `a` is not a
   string. */
static int set_name(tree_ctx_t *ctx, char *dst, size_t cap, const tree_val_t *a)
{
    if (!is_s(a)) return -1;
    snprintf(dst, cap, "%.63s", a->s);
    tree_mark_dirty(ctx);
    return 0;
}

/* Like set_name but uses the FULL destination capacity — media URL leaves
 * (fixture-type image, gobo image) carry paths longer than 63 chars. */
static int set_media_str(tree_ctx_t *ctx, char *dst, size_t cap, const tree_val_t *a)
{
    if (!is_s(a)) return -1;
    snprintf(dst, cap, "%s", a->s);
    tree_mark_dirty(ctx);
    return 0;
}

/* Apply a single leaf write (already parsed into L). 0 ok, -1 refused
   (reason in `err`; a type mismatch leaves it empty). */
int apply_leaf(tree_ctx_t *ctx, const tree_loc_t *L, const tree_val_t *a,
               char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    float fa;
    if (!S) { snprintf(err, errcap, "no show"); return -1; }

    switch (L->loc) {
    case LOC_FAM: {
        int fi = tree_ensure_family(ctx, (dmx_id_t)L->id, err, errcap);
        if (fi < 0) return -1;
        fam_t *f = &S->families[fi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, f->name, sizeof f->name, a);
        else if (!strcmp(L->leaf, "blend")) {
            if (!is_s(a) || blend_parse(a->s, &f->default_blend) < 0) return -1;
            /* family default_blend is only a default for new channel types;
               the compiled graph reads each channel type's own blend. */
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else if (!strcmp(L->leaf, "react_gm")) {
            if (!need_TF(a)) return -1;
            f->react_gm = is_T(a) ? 1 : 0;
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
    }

    case LOC_CT: {
        dmx_id_t fam = DMX_ID_NONE;
        if (!strcmp(L->leaf, "family")) {
            if (!is_i(a)) return -1;
            fam = (dmx_id_t)a->i;
            if (fam == DMX_ID_NONE || (S && find_fam(S, fam) < 0))
                { snprintf(err, errcap, "unknown family"); return -1; }
        }
        int ci = tree_ensure_channel_type(ctx, (dmx_id_t)L->id, fam, err, errcap);
        if (ci < 0) return -1;
        chtype_t *c = &S->chtypes[ci];
        if (!strcmp(L->leaf, "family")) {
            c->family = fam;
            /* the compiled graph keys attrs on channel_type id, never on
               the family container; moving a CT between families is UI-only. */
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else if (!strcmp(L->leaf, "name"))
            return set_name(ctx, c->name, sizeof c->name, a);
        else if (!strcmp(L->leaf, "blend")) {
            if (!is_s(a) || blend_parse(a->s, &c->blend) < 0) return -1;
        } else if (!strcmp(L->leaf, "react_gm")) {
            if (!need_TF(a)) return -1;
            c->react_gm = is_T(a) ? 1 : 0;
        } else if (!strcmp(L->leaf, "default_value")) {
            if (farg(a, &fa) < 0) return -1;
            c->default_value = fa;
            /* live: rewrite the per-attr home value in the engine arena
               (no recompile). NULL engine = compile pending / empty
               show — the model is updated, the pending compile bakes it.
               No /revision bump: the edit reaches running clients via
               the leaf push (→ mirror.applyLeaf), and a fresh/reloaded
               client always fetches the current defaultValue from /show
               on connect — nothing reads defaultValue from a stale /show
               mid-session. */
            dmx_show_set_channel_type_default(ctx->engine, (dmx_id_t)L->id, fa);
            return 0;                       /* live: no struct change */
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_FT: {
        int fi = tree_ensure_fixture_type(ctx, (dmx_id_t)L->id, err, errcap);
        if (fi < 0) return -1;
        ft_t *ft = &S->ftypes[fi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, ft->name, sizeof ft->name, a);
        else if (!strcmp(L->leaf, "image"))
            return set_media_str(ctx, ft->image, sizeof ft->image, a);
        else { snprintf(err, errcap, "unknown leaf"); return -1; }
    }

    case LOC_FT_GOBO: {
        int fi = S ? find_ft(S, (dmx_id_t)L->id) : -1;
        if (fi < 0) { snprintf(err, errcap, "unknown fixture_type"); return -1; }
        ft_t *ft = &S->ftypes[fi];
        if (L->slot < 0 || L->slot > ft->n_gobos)
            { snprintf(err, errcap, "bad gobo slot"); return -1; }
        if (L->slot == ft->n_gobos) {
            /* create-on-first-write, same as channels */
            int rc;
            SHOW_ROOM(rc, ft->gobos, ft->cap_gobos, ft->n_gobos, CAP_FT_GOBO);
            if (rc) { snprintf(err, errcap, rc == -1 ? "fixture_type gobos cap" : "out of memory"); return -1; }
            snprintf(ft->gobos[ft->n_gobos].name, sizeof ft->gobos[ft->n_gobos].name,
                     "Gobo %d", ft->n_gobos + 1);
            ft->n_gobos++;
            struct_dirty(ctx);          /* new container → manifest shape changed */
        }
        ft_gobo_t *g = &ft->gobos[L->slot];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, g->name, sizeof g->name, a);
        if (!strcmp(L->leaf, "image"))
            return set_media_str(ctx, g->image, sizeof g->image, a);
        { snprintf(err, errcap, "unknown leaf"); return -1; }
    }

    case LOC_FT_CHAN: {
        int fi = S ? find_ft(S, (dmx_id_t)L->id) : -1;
        if (fi < 0) { snprintf(err, errcap, "unknown fixture_type"); return -1; }
        ft_t *ft = &S->ftypes[fi];
        if (L->slot < 0 || L->slot > ft->n_chans)
            { snprintf(err, errcap, "bad channel slot"); return -1; }
        if (L->slot == ft->n_chans) {
            int rc;
            SHOW_ROOM(rc, ft->chans, ft->cap_chans, ft->n_chans, CAP_FT_CH);
            if (rc) { snprintf(err, errcap, rc == -1 ? "fixture_type channels cap" : "out of memory"); return -1; }
            ft->chans[ft->n_chans].dmx_channel = 1;
            ft->n_chans++;
            struct_dirty(ctx);
        }
        ft_chan_t *c = &ft->chans[L->slot];
        if (!strcmp(L->leaf, "channel_type")) {
            if (!is_i(a)) return -1;
            if (find_chtype(S, (dmx_id_t)a->i) < 0) { snprintf(err, errcap, "unknown channel type %lld", a->i); return -1; }
            c->channel_type = (dmx_id_t)a->i;
        } else if (!strcmp(L->leaf, "sub")) {
            if (!is_i(a)) return -1;
            c->sub_id = a->i;
        } else if (!strcmp(L->leaf, "dmx_channel")) {
            if (!is_i(a) || a->i < 1 || a->i > 512) return -1;
            c->dmx_channel = a->i;
        } else if (!strcmp(L->leaf, "resolution")) {
            if (!is_s(a) || res_parse(a->s, &c->res) < 0) return -1;
        } else if (!strcmp(L->leaf, "invert")) {
            if (!need_TF(a)) return -1;
            c->invert = is_T(a) ? 1 : 0;
        } else if (!strcmp(L->leaf, "default_value")) {
            if (farg(a, &fa) < 0) return -1;
            c->default_value = fa;
            /* live: rewrite the per-attr home value in the engine arena
               for every fixture of this type (no recompile). Same as the
               channel-type default: no /revision bump — the leaf push +
               a fresh /show on connect carry the value. */
            dmx_show_set_ft_channel_default(ctx->engine, (dmx_id_t)L->id, L->slot, fa);
            return 0;                       /* live: no struct change */
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_FIX: {
        dmx_id_t ft_ref = DMX_ID_NONE;
        if (!strcmp(L->leaf, "fixture_type")) {
            if (!is_i(a)) return -1;
            ft_ref = (dmx_id_t)a->i;
            if (ft_ref == DMX_ID_NONE || (S && find_ft(S, ft_ref) < 0))
                { snprintf(err, errcap, "unknown fixture_type"); return -1; }
        }
        int fi = tree_ensure_fixture(ctx, (dmx_id_t)L->id, ft_ref, err, errcap);
        if (fi < 0) return -1;
        fixture_t *f = &S->fixtures[fi];
        if (!strcmp(L->leaf, "fixture_type")) {
            f->ft_id = ft_ref;
        } else if (!strcmp(L->leaf, "name"))
            return set_name(ctx, f->name, sizeof f->name, a);
        else if (!strcmp(L->leaf, "universe")) {
            if (!is_i(a) || a->i < 1 || a->i > DMX_MAX_UNIVERSES) return -1;
            f->universe = a->i;
        } else if (!strcmp(L->leaf, "address")) {
            if (!is_i(a) || a->i < 1 || a->i > 512) return -1;
            f->address = a->i;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_GRP: {
        int gi = tree_ensure_group(ctx, (dmx_id_t)L->id, err, errcap);
        if (gi < 0) return -1;
        group_t *g = &S->groups[gi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, g->name, sizeof g->name, a);
        else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_GRP_LINE: {
        int gi = S ? find_group(S, (dmx_id_t)L->id) : -1;
        if (gi < 0) { snprintf(err, errcap, "unknown group"); return -1; }
        group_t *g = &S->groups[gi];
        if (L->slot < 0 || L->slot > g->n_lines)
            { snprintf(err, errcap, "bad line index"); return -1; }
        if (L->slot == g->n_lines) {
            int rc;
            SHOW_ROOM(rc, g->lines, g->cap_lines, g->n_lines, CAP_GROUP_LINES);
            if (rc) { snprintf(err, errcap, rc == -1 ? "group lines cap" : "out of memory"); return -1; }
            g->lines[g->n_lines].plus = 1;
            g->lines[g->n_lines].target = DMX_SEL_FIXTURE;
            g->n_lines++;
            struct_dirty(ctx);
        }
        group_line_t *ln = &g->lines[L->slot];
        if (!strcmp(L->leaf, "plus")) {
            if (!need_TF(a)) return -1;
            ln->plus = is_T(a) ? 1 : 0;
        } else if (!strcmp(L->leaf, "target")) {
            if (!is_s(a) || sel_parse(a->s, &ln->target) < 0) return -1;
        } else if (!strcmp(L->leaf, "from")) {
            if (!is_i(a)) return -1;
            ln->from = (dmx_id_t)a->i;
        } else if (!strcmp(L->leaf, "thru")) {
            if (!need_TF(a)) return -1;
            ln->thru = is_T(a) ? 1 : 0;
        } else if (!strcmp(L->leaf, "to")) {
            if (!is_i(a)) return -1;
            ln->to = (dmx_id_t)a->i;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_PRE: {
        int pi = tree_ensure_preset(ctx, (dmx_id_t)L->id, err, errcap);
        if (pi < 0) return -1;
        preset_t *p = &S->presets[pi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, p->name, sizeof p->name, a);
        else if (!strcmp(L->leaf, "scope")) {
            if (!is_s(a) || scope_parse(a->s, &p->scope) < 0) return -1;
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_PRE_VAL:
        if (farg(a, &fa) < 0) return -1;
        if (!S) return -1;
        if (find_preset(S, (dmx_id_t)L->id) < 0) { snprintf(err, errcap, "unknown preset"); return -1; }
        if (dmx_show_preset_add_value(S, (dmx_id_t)L->id, (dmx_id_t)L->id2, (int)L->sub,
                                      (dmx_id_t)L->universe, fa) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add preset value failed"); return -1; }
        tree_mark_dirty(ctx);   /* preset values are in /show */
        return 0;

    case LOC_CL: {
        int ci = tree_ensure_cuelist(ctx, (dmx_id_t)L->id, err, errcap);
        if (ci < 0) return -1;
        cuelist_t *cl = &S->cuelists[ci];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, cl->name, sizeof cl->name, a);
        else if (!strcmp(L->leaf, "mode")) {
            if (!is_s(a) || clmode_parse(a->s, &cl->mode) < 0) return -1;
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else if (!strcmp(L->leaf, "tracking")) {
            if (!is_s(a) || track_parse(a->s, &cl->tracking) < 0) return -1;
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        } else if (!strcmp(L->leaf, "fade")) {
            if (farg(a, &fa) < 0) return -1;
            cl->fade_sec = fa;
            /* live: the engine reads the default fade at GO time; update the
               slot so the next trigger uses it. Steady output is unaffected. */
            dmx_show_cuelist_set_fade(ctx->engine, (dmx_id_t)L->id, fa);
            tree_mark_dirty(ctx);   /* fade_sec is in /show */
            return 0;
        } else if (!strcmp(L->leaf, "off_fade")) {
            if (farg(a, &fa) < 0) return -1;
            cl->off_fade_sec = fa;
            dmx_show_cuelist_set_off_fade(ctx->engine, (dmx_id_t)L->id, fa);
            tree_mark_dirty(ctx);   /* off_fade_sec is in /show */
            return 0;
        } else if (!strcmp(L->leaf, "level")) {
            if (farg(a, &fa) < 0) return -1;
            /* live; no engine (empty show / compile pending): the host
               re-applies its live values when a fresh engine compiles */
            dmx_show_cuelist_level(ctx->engine, (dmx_id_t)L->id, fa);
            return 0;
        } else if (!strcmp(L->leaf, "current")) {
            if (farg(a, &fa) < 0) return -1;
            float cue = fa;
            if (cue <= 0.0f) {
                dmx_show_cuelist_off(ctx->engine, (dmx_id_t)L->id);
            } else {
                if (find_cue(cl, cue) < 0) { snprintf(err, errcap, "unknown cue %g", (double)cue); return -1; }
                tree_cuelist_goto(ctx, (dmx_id_t)L->id, cue, 0);   /* no engine: re-applied on compile */
            }
            return 0;                                   /* live */
        } else if (!strcmp(L->leaf, "tc_en")) {
            if (!need_TF(a)) return -1;
            cl->tc_enabled = is_T(a) ? 1 : 0;
            /* metadata only — the scheduler reads the model each tick;
               the revision bump below resets its cursors (join-in-progress) */
            tree_mark_dirty(ctx);
            return 0;
        } else if (!strcmp(L->leaf, "tc_offset")) {
            if (farg(a, &fa) < 0) return -1;
            cl->tc_offset_sec = fa;
            tree_mark_dirty(ctx);
            return 0;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_CUE: {
        int ci = S ? find_cuelist(S, (dmx_id_t)L->id) : -1;
        if (ci < 0) { snprintf(err, errcap, "unknown cuelist"); return -1; }
        cuelist_t *cl = &S->cuelists[ci];
        int qi = find_cue(cl, (float)L->cue);
        if (qi < 0) {
            if (dmx_show_cuelist_add_cue(S, (dmx_id_t)L->id, (float)L->cue, "",
                                         0.5f, 0, 0) == DMX_ID_NONE)
                { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add cue failed"); return -1; }
            qi = find_cue(cl, (float)L->cue);
            struct_dirty(ctx);
        }
        cue_t *c = &cl->cues[qi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, c->name, sizeof c->name, a);
        else if (!strcmp(L->leaf, "fade")) {
            if (farg(a, &fa) < 0) return -1;
            c->fade_sec = fa;
            tree_mark_dirty(ctx);   /* cue fields are in /show */
            return 0;
        } else if (!strcmp(L->leaf, "delay")) {
            if (farg(a, &fa) < 0) return -1;
            c->delay_sec = fa;
            tree_mark_dirty(ctx);   /* cue fields are in /show */
            return 0;
        } else if (!strcmp(L->leaf, "follow")) {
            if (farg(a, &fa) < 0) return -1;
            c->auto_follow_sec = fa;
            tree_mark_dirty(ctx);   /* cue fields are in /show */
            return 0;
        } else if (!strcmp(L->leaf, "time")) {
            if (farg(a, &fa) < 0) return -1;
            c->tc_time_sec = fa > 0 ? fa : 0;
            tree_mark_dirty(ctx);   /* cue fields are in /show */
            return 0;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_CUE_VAL:
        if (farg(a, &fa) < 0) return -1;
        if (!S) return -1;
        if (find_cuelist(S, (dmx_id_t)L->id) < 0 || find_cue(&S->cuelists[find_cuelist(S, (dmx_id_t)L->id)], (float)L->cue) < 0)
            { snprintf(err, errcap, "unknown cue"); return -1; }
        if (dmx_show_cue_set(S, (dmx_id_t)L->id, (float)L->cue, (dmx_id_t)L->id2,
                            (int)L->sub, (dmx_id_t)L->universe, fa) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "cue set failed"); return -1; }
        /* live: if this cue is the cuelist's active cue, retarget the
           running crossfade now. Otherwise the model edit is storage that
           the next GO bakes. NULL engine = compile pending / empty show:
           the model is updated, the pending compile bakes it. */
        dmx_show_refresh_cue_target(ctx->engine, (dmx_id_t)L->id, (float)L->cue);
        tree_mark_dirty(ctx);   /* cue values are in /show */
        return 0;                                   /* live: no struct change */

    case LOC_EFF: {
        int ei = tree_ensure_effect(ctx, (dmx_id_t)L->id, err, errcap);
        if (ei < 0) return -1;
        effect_t *e = &S->effects[ei];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, e->name, sizeof e->name, a);
        else if (!strcmp(L->leaf, "speed")) {
            if (farg(a, &fa) < 0) return -1;
            if (!(fa >= 0.0f)) { snprintf(err, errcap, "speed must be >= 0 Hz"); return -1; }
            e->speed_hz = fa;
            /* speed == master rate: fan out to every row, live + persistent,
               so the shapes all run at the given Hz immediately. Live only —
               no recompile and no /revision bump (consistent with effect
               size + row origin/rate_hz/size): the leaf push reaches the
               mirror via applyLeaf, and a fresh/reloaded client fetches the
               current speed_hz + row rates from /show on connect. */
            for (int r = 0; r < e->n_rows; r++) {
                if (e->rows[r].master_id > 0) continue;   /* bound to a speedmaster */
                e->rows[r].rate_hz = fa;    /* persist for a future recompile */
                dmx_show_effect_row_rate(ctx->engine, (dmx_id_t)L->id, r, fa);
            }
            return 0;                       /* live: no struct change */
        } else if (!strcmp(L->leaf, "size")) {
            if (farg(a, &fa) < 0) return -1;
            dmx_show_effect_size(ctx->engine, (dmx_id_t)L->id, fa);   /* NULL engine: no-op */
            return 0;                                   /* live */
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_EFF_ROW: {
        int ei = S ? find_effect(S, (dmx_id_t)L->id) : -1;
        if (ei < 0) { snprintf(err, errcap, "unknown effect"); return -1; }
        effect_t *e = &S->effects[ei];
        if (L->slot < 0 || L->slot > e->n_rows)
            { snprintf(err, errcap, "bad row index"); return -1; }
        if (L->slot == e->n_rows) {
            int rc;
            SHOW_ROOM(rc, e->rows, e->cap_rows, e->n_rows, CAP_EFF_ROWS);
            if (rc) { snprintf(err, errcap, rc == -1 ? "effect rows cap" : "out of memory"); return -1; }
            e->rows[e->n_rows].curve_id = DMXE_CURVE_SINE;
            e->rows[e->n_rows].rate_hz = 1.0f;
            e->rows[e->n_rows].width = 0.5f;   /* square_pwm duty default */
            e->n_rows++;
            struct_dirty(ctx);
        }
        eff_row_t *r = &e->rows[L->slot];
        if (!strcmp(L->leaf, "channel_type")) {
            if (!is_i(a)) return -1;
            if (find_chtype(S, (dmx_id_t)a->i) < 0) { snprintf(err, errcap, "unknown channel type %lld", a->i); return -1; }
            r->channel_type = (dmx_id_t)a->i;
        } else if (!strcmp(L->leaf, "curve")) {
            if (!is_s(a) || curve_parse(a->s, &r->curve_id) < 0) return -1;
        } else if (!strcmp(L->leaf, "origin")) {
            if (farg(a, &fa) < 0) return -1;
            r->curve_origin = fa;
            /* live: rewrite the LFO baseline the compiled graph re-reads
               every tick (no recompile). NULL engine = compile pending. */
            dmx_show_effect_row_origin(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live: no struct change */
        } else if (!strcmp(L->leaf, "rate_hz")) {
            if (farg(a, &fa) < 0) return -1;
            r->rate_hz = fa;
            /* bound rows take their live rate from the speedmaster; the
               stored rate_hz is just the fallback after unbinding. */
            if (r->master_id == 0)
                dmx_show_effect_row_rate(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else if (!strcmp(L->leaf, "master")) {
            if (!is_i(a) || a->i < 0) return -1;
            r->master_id = (dmx_id_t)a->i;
            /* rebind the live rate from the new source: master bpm/60 when
               bound and present, otherwise back to the local rate_hz. The
               next compile bakes the same choice into the graph. */
            float rate = r->rate_hz;
            int mi = r->master_id > 0 ? find_speedmaster(S, r->master_id) : -1;
            if (mi >= 0) rate = S->speedmasters[mi].bpm * (1.0f / 60.0f);
            dmx_show_effect_row_rate(ctx->engine, (dmx_id_t)L->id, (int)L->slot, rate);
            struct_dirty(ctx);              /* binding is structural metadata */
            return 0;
        } else if (!strcmp(L->leaf, "size")) {
            if (farg(a, &fa) < 0) return -1;
            r->size = fa;
            dmx_show_effect_row_size(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else if (!strcmp(L->leaf, "mode")) {
            if (!is_s(a) || effmode_parse(a->s, &r->mode) < 0) return -1;
        } else if (!strcmp(L->leaf, "direction")) {
            if (!is_s(a) || effdir_parse(a->s, &r->direction) < 0) return -1;
        } else if (!strcmp(L->leaf, "group")) {
            if (!is_i(a)) return -1;
            r->group_id = (dmx_id_t)a->i;
        } else if (!strcmp(L->leaf, "buddying")) {
            if (!is_i(a)) return -1;
            r->buddying = a->i;
        } else if (!strcmp(L->leaf, "wings")) {
            if (!is_i(a)) return -1;
            r->wings = a->i;
        } else if (!strcmp(L->leaf, "offset")) {
            if (farg(a, &fa) < 0) return -1;
            r->offset = fa;
            /* live: phase spread is a per-tick LFO coefficient. */
            dmx_show_effect_row_offset(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else if (!strcmp(L->leaf, "swing")) {
            if (farg(a, &fa) < 0) return -1;
            r->swing = fa;
            /* live: asymmetric attack is a per-tick LFO coefficient
               (clamped to 0..0.95 by the model setter). */
            dmx_show_effect_row_swing(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else if (!strcmp(L->leaf, "seed")) {
            if (farg(a, &fa) < 0) return -1;
            r->seed = fa;
            /* live: random/noise seed is a per-tick LFO coefficient. */
            dmx_show_effect_row_seed(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else if (!strcmp(L->leaf, "width")) {
            if (farg(a, &fa) < 0) return -1;
            r->width = fa;
            /* live: square_pwm duty is a per-tick LFO coefficient
               (clamped to 0..1 by the model setter). */
            dmx_show_effect_row_width(ctx->engine, (dmx_id_t)L->id, (int)L->slot, fa);
            return 0;                       /* live */
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        struct_dirty(ctx);
        return 0;
    }

    case LOC_PROG_VAL:
        if (farg(a, &fa) < 0) return -1;
        /* the programmer lives in the show model: a compile applies it */
        if (dmx_show_programmer_set(S, (dmx_id_t)L->id2, (int)L->sub, (dmx_id_t)L->universe,
                                    fa, DMX_ID_NONE) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "programmer full"); return -1; }
        dmx_show_apply_programmer(ctx->engine);   /* live: DMX follows now */
        return 0;                                   /* live */

    case LOC_UNI:
        if (!strcmp(L->leaf, "name")) {
            if (!is_s(a)) return -1;
            dmx_show_universe_set_name(S, (uint32_t)L->id, a->s);
            tree_mark_dirty(ctx);    /* metadata edit → refetch /show */
            return 0;
        }
        snprintf(err, errcap, "unknown leaf");
        return -1;

    case LOC_IFACE: {
        int fi = tree_ensure_iface(ctx, (dmx_id_t)L->id, err, errcap);
        if (fi < 0) return -1;
        iface_t *ifc = &S->interfaces[fi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, ifc->name, sizeof ifc->name, a);
        else if (!strcmp(L->leaf, "enabled")) {
            if (!need_TF(a)) return -1;
            ifc->enabled = is_T(a) ? 1 : 0;
        } else if (!strcmp(L->leaf, "protocol")) {
            if (!is_s(a) || (strcmp(a->s, "artnet") != 0
                             && strcmp(a->s, "sacn") != 0
                             && strcmp(a->s, "both") != 0))
                { snprintf(err, errcap, "unknown protocol (artnet|sacn|both)"); return -1; }
            snprintf(ifc->protocol, sizeof ifc->protocol, "%.15s", a->s);
        } else if (!strcmp(L->leaf, "host")) {
            if (!is_s(a) || !a->s[0]) return -1;
            if (!artnet_parse_ip(a->s, 0)) { snprintf(err, errcap, "bad IPv4 address"); return -1; }
            snprintf(ifc->host, sizeof ifc->host, "%.45s", a->s);
        } else if (!strcmp(L->leaf, "port")) {
            if (!is_i(a) || a->i < 1 || a->i > 65535) return -1;
            ifc->dst_port = (uint16_t)a->i;
        } else if (!strcmp(L->leaf, "net")) {
            if (!is_i(a) || a->i < 0 || a->i > 127) return -1;
            ifc->net = (uint8_t)a->i;
        } else if (!strcmp(L->leaf, "subnet")) {
            if (!is_i(a) || a->i < 0 || a->i > 15) return -1;
            ifc->subnet = (uint8_t)a->i;
        } else if (!strcmp(L->leaf, "art_universe")) {
            if (!is_i(a) || a->i < 0 || a->i > 15) return -1;
            ifc->art_uni = (uint8_t)a->i;
        } else if (!strcmp(L->leaf, "universe")) {
            if (!is_i(a) || a->i < 1 || a->i > DMX_MAX_UNIVERSES) return -1;
            ifc->universe = (uint8_t)a->i;
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
        tree_mark_dirty(ctx);    /* output config → refetch /show (no recompile) */
        return 0;
    }

    case LOC_SPEEDMASTER: {
        int mi = tree_ensure_speedmaster(ctx, (dmx_id_t)L->id, err, errcap);
        if (mi < 0) return -1;
        speedmaster_t *sm = &S->speedmasters[mi];
        if (!strcmp(L->leaf, "name"))
            return set_name(ctx, sm->name, sizeof sm->name, a);
        else if (!strcmp(L->leaf, "bpm")) {
            if (farg(a, &fa) < 0) return -1;
            /* clamp like the model (0 pauses bound rows, 1000 cap). */
            if (!(fa >= 0.0f)) fa = 0.0f;
            if (fa > 1000.0f) fa = 1000.0f;
            sm->bpm = fa;
            /* live: retarget every compiled row bound to this master —
               no recompile, same discipline as effect size / row rate. */
            dmx_show_speedmaster_bpm(ctx->engine, (dmx_id_t)L->id, fa);
            return 0;                       /* live */
        } else { snprintf(err, errcap, "unknown leaf"); return -1; }
    }

    case LOC_TC: {
        tc_clock_t *tc = &ctx->tc;
        if (!strcmp(L->leaf, "source")) {
            if (!is_s(a)) return -1;
            tc_source_t src;
            if (!strcmp(a->s, "off")) src = TC_SRC_OFF;
            else if (!strcmp(a->s, "mtc")) src = TC_SRC_MTC;
            else if (!strcmp(a->s, "manual")) src = TC_SRC_MANUAL;
            else { snprintf(err, errcap, "unknown source (off|mtc|manual)"); return -1; }
            if (src != tc->source) {
                tc->source = src;
                tc->running = 0;
                tc->started = 0;
                tc->qf_seen = 0;
                memset(tc->qf_val, 0, sizeof tc->qf_val);
            }
            return 0;
        }
        if (!strcmp(L->leaf, "position")) {
            /* seek: seconds → h:m:s:f at the current rate (jam-guarded) */
            if (farg(a, &fa) < 0) return -1;
            double pos = fa < 0 ? 0 : fa;
            float fps = tc->fps > 0 ? tc->fps : 30.0f;
            long long whole = (long long)pos;
            int f2 = (int)((pos - (double)whole) * fps + 1e-6);
            if (f2 >= (int)fps) f2 = (int)fps - 1;
            int h = (int)(whole / 3600), m = (int)((whole / 60) % 60), s2 = (int)(whole % 60);
            if (h > 23) h = 23;
            /* an external decoder seeking the clock arms it (paused manual
               free-run); qf streams auto-arm to mtc in tc_qf */
            int was_off = tc->source == TC_SRC_OFF;
            tc_set_hmsf(tc, h, m, s2, f2, -1.0f, ctx->now_us);
            if (was_off) tc->source = TC_SRC_MANUAL;
            return 0;
        }
        if (!strcmp(L->leaf, "fps")) {
            if (farg(a, &fa) < 0) return -1;
            float fps = (float)(int)(fa + 0.5f);
            if (fps < 1) fps = 1;
            if (fps > 120) fps = 120;
            tc->fps = fps;
            return 0;
        }
        if (!strcmp(L->leaf, "running")) {
            if (!need_TF(a)) return -1;
            int run = is_T(a) ? 1 : 0;
            if (run && tc->source != TC_SRC_MANUAL)
                { snprintf(err, errcap, "running requires timecode source manual"); return -1; }
            tc->running = run;
            if (run) tc->sync_us = ctx->now_us;    /* start from here */
            return 0;
        }
        if (!strcmp(L->leaf, "qf")) {
            if (!is_i(a) || a->i < 0 || a->i > 255)
                { snprintf(err, errcap, "qf expects one MTC data byte (0..255)"); return -1; }
            tc_qf(tc, (uint8_t)a->i, ctx->now_us);   /* auto-arms an off clock to mtc */
            return 0;
        }
        snprintf(err, errcap, "unknown leaf");
        return -1;
    }

    case LOC_MASTER:
        if (!strcmp(L->leaf, "grand")) {
            if (farg(a, &fa) < 0) return -1;
            ctx->last_gm = fa < 0 ? 0 : fa > 1 ? 1 : fa;
            tree_apply_masters(ctx);
            return 0;
        }
        if (!strcmp(L->leaf, "blackout")) {
            /* zero output without moving the grand master */
            if (!need_TF(a)) return -1;
            ctx->blackout = is_T(a) ? 1 : 0;
            tree_apply_masters(ctx);
            return 0;
        }
        if (L->id > 0) {
            if (farg(a, &fa) < 0) return -1;
            float *lv = tree_group_master(ctx, (dmx_id_t)L->id);
            if (!lv) { snprintf(err, errcap, "too many group masters"); return -1; }
            *lv = fa;                       /* clamped by the engine */
            tree_apply_masters(ctx);
            return 0;
        }
        snprintf(err, errcap, "unknown master");
        return -1;

    default:
        snprintf(err, errcap, "unknown address");
        return -1;
    }
}

/* ── deletes ───────────────────────────────────────────────────────── */

int do_delete(tree_ctx_t *ctx, const tree_loc_t *L, char *err, size_t errcap)
{
    dmx_show_t *S = ctx->show;
    int rc = 0;
    int root = L->leaf[0] == 0;
    if (!S) { snprintf(err, errcap, "no show"); return -1; }
    switch (L->loc) {
    case LOC_FAM:      if (!root) goto bad; rc = dmx_show_delete_family(S, (dmx_id_t)L->id); break;
    case LOC_CT:       if (!root) goto bad; rc = dmx_show_delete_channel_type(S, (dmx_id_t)L->id); break;
    case LOC_FT:       if (!root) goto bad; rc = dmx_show_delete_fixture_type(S, (dmx_id_t)L->id); break;
    case LOC_FIX:      if (!root) goto bad; rc = dmx_show_delete_fixture(S, (dmx_id_t)L->id); break;
    case LOC_GRP:      if (!root) goto bad; rc = dmx_show_delete_group(S, (dmx_id_t)L->id); break;
    case LOC_PRE:      if (!root) goto bad; rc = dmx_show_delete_preset(S, (dmx_id_t)L->id); break;
    case LOC_CL:       if (!root) goto bad; rc = dmx_show_delete_cuelist(S, (dmx_id_t)L->id); break;
    case LOC_EFF:      if (!root) goto bad; rc = dmx_show_delete_effect(S, (dmx_id_t)L->id); break;
    case LOC_FT_CHAN:  rc = dmx_show_ft_del_channel(S, (dmx_id_t)L->id, (int)L->slot); break;
    case LOC_FT_GOBO:  rc = dmx_show_ft_del_gobo(S, (dmx_id_t)L->id, (int)L->slot); break;
    case LOC_GRP_LINE: rc = dmx_show_group_del_line(S, (dmx_id_t)L->id, (int)L->slot); break;
    case LOC_EFF_ROW:  rc = dmx_show_effect_del_row(S, (dmx_id_t)L->id, (int)L->slot); break;
    case LOC_CUE:      if (!root) goto bad; rc = dmx_show_cue_delete(S, (dmx_id_t)L->id, (float)L->cue); break;
    case LOC_CUE_VAL:
        if (dmx_show_cue_del_entry(S, (dmx_id_t)L->id, (float)L->cue, (dmx_id_t)L->id2,
                                   (int)L->sub, (dmx_id_t)L->universe) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "delete failed"); return -1; }
        /* live: retarget the running crossfade when this is the active cue */
        dmx_show_refresh_cue_target(ctx->engine, (dmx_id_t)L->id, (float)L->cue);
        tree_mark_dirty(ctx);
        return 0;
    case LOC_PRE_VAL:
        if (dmx_show_preset_del_value(S, (dmx_id_t)L->id, (dmx_id_t)L->id2,
                                      (int)L->sub, (dmx_id_t)L->universe) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "delete failed"); return -1; }
        tree_mark_dirty(ctx);
        return 0;
    case LOC_IFACE:
        /* output config only — no engine recompile on delete */
        if (!root) goto bad;
        if (dmx_show_delete_interface(S, (dmx_id_t)L->id) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "delete failed"); return -1; }
        tree_mark_dirty(ctx);
        return 0;
    case LOC_SPEEDMASTER:
        /* rate source only — no engine recompile on delete (bound rows
           fall back to their local rate at the next compile). */
        if (!root) goto bad;
        if (dmx_show_delete_speedmaster(S, (dmx_id_t)L->id) != 0)
            { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "delete failed"); return -1; }
        tree_mark_dirty(ctx);
        return 0;
    case LOC_UNI:
        dmx_show_universe_set_name(S, (uint32_t)L->id, "");   /* back to the default name */
        tree_mark_dirty(ctx);
        return 0;
    case LOC_PROG:
        dmx_show_programmer_clear(S);
        dmx_show_apply_programmer(ctx->engine);
        return 0;
    case LOC_PROG_VAL:
        dmx_show_programmer_release(S, (dmx_id_t)L->id2, (int)L->sub, (dmx_id_t)L->universe);
        dmx_show_apply_programmer(ctx->engine);
        return 0;
    default:
        goto bad;
    }
    if (rc != 0) { snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "delete failed"); return -1; }
    struct_dirty(ctx);
    return 0;
bad:
    snprintf(err, errcap, "not deletable");
    return -1;
}

/* ── media attachment (see tree.h) ──────────────────────────────────
   Model writes for operator artwork (the GDTF import). Display-only: no
   recompile. */
int tree_ft_set_image(tree_ctx_t *ctx, dmx_id_t ft_id, const char *url,
                      char *err, size_t errcap)
{
    dmx_show_t *S = ctx ? ctx->show : NULL;
    if (dmx_show_ft_set_image(S, ft_id, url) != 0) {
        snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "set image failed");
        return -1;
    }
    tree_mark_dirty(ctx);
    return 0;
}

int tree_ft_add_gobo(tree_ctx_t *ctx, dmx_id_t ft_id, const char *name,
                     const char *url, char *err, size_t errcap)
{
    dmx_show_t *S = ctx ? ctx->show : NULL;
    if (dmx_show_ft_add_gobo(S, ft_id, name, url) < 0) {
        snprintf(err, errcap, "%s", dmx_show_error(S) ? dmx_show_error(S) : "add gobo failed");
        return -1;
    }
    tree_mark_dirty(ctx);
    return 0;
}
