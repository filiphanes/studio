/* tree_proto.c — the tree layer's orchestration: ctx lifecycle, compile
 * policy and runtime preservation, masters, the timecode clock and its cue
 * scheduler, and the reports of what the engine did by itself. Leaf
 * appliers live in tree_leaf.c (see tree_priv.h). */

#include "tree_priv.h"

/* ── structural change bookkeeping ─────────────────────────────────── */

void struct_dirty(tree_ctx_t *ctx)
{
    ctx->dirty = 1;
    ctx->revision++;
    /* struct_dirty destroys the engine EAGERLY, so the live state must be
       captured here, before the destroy — tree_compile re-applies it. */
    if (!ctx->runtime_snap) ctx->runtime_snap = dmx_show_runtime_capture(ctx->engine);
    if (ctx->engine) { dmx_show_engine_destroy(ctx->engine); ctx->engine = NULL; }
    if (ctx->compile_policy == 0) {
        ctx->compile_now = 1;                 /* eager: compile after the write */
    } else if (ctx->compile_policy > 0) {
        if (ctx->compile_at_us < 0)
            ctx->compile_at_us = ctx->now_us + (int64_t)ctx->compile_policy * 1000;
    }                                         /* -1: manual only */
}

void tree_mark_dirty(tree_ctx_t *ctx)
{
    ctx->revision++;                /* model changed (also re-arms the timecode cursors) */
}

int tree_dirty(tree_ctx_t *ctx) { return ctx ? ctx->dirty : 0; }
void tree_mark_structural(tree_ctx_t *ctx) { if (ctx) struct_dirty(ctx); }
int tree_revision(tree_ctx_t *ctx) { return ctx ? ctx->revision : 0; }
dmx_show_t *tree_show(tree_ctx_t *ctx) { return ctx ? ctx->show : NULL; }
dmx_show_engine_t *tree_engine(tree_ctx_t *ctx) { return ctx ? ctx->engine : NULL; }
float tree_grand_master(tree_ctx_t *ctx) { return ctx ? ctx->last_gm : 1.0f; }
int tree_blackout(tree_ctx_t *ctx) { return ctx ? ctx->blackout : 0; }

void tree_set_compile_policy(tree_ctx_t *ctx, int ms)
{
    if (!ctx) return;
    ctx->compile_policy = ms;
    ctx->compile_at_us = -1;
    if (ms == 0 && ctx->dirty) ctx->compile_now = 1;
    else if (ms > 0 && ctx->dirty) ctx->compile_at_us = ctx->now_us + (int64_t)ms * 1000;
}

void tree_set_callbacks(tree_ctx_t *ctx, tree_current_fn on_current,
                        tree_compiled_fn on_compiled, void *opaque)
{
    if (!ctx) return;
    ctx->on_current = on_current;
    ctx->on_compiled = on_compiled;
    ctx->cb_opaque = opaque;
}

int tree_compile(tree_ctx_t *ctx)
{
    if (!ctx || !ctx->show) return -1;
    /* Preserve the live playback state (engine clock, active cues, levels,
       effect sizes) across the recompile — otherwise every model edit
       would reset the running show. The snapshot was taken in
       struct_dirty, before the old engine was destroyed (or here, for a
       compile with the engine still up); the programmer lives in the show
       model and survives on its own. */
    if (ctx->engine && !ctx->runtime_snap)
        ctx->runtime_snap = dmx_show_runtime_capture(ctx->engine);
    dmx_show_engine_t *ne = dmx_show_compile(ctx->show);
    if (!ne) return -1;                 /* keep the old engine (if any) running */
    int fresh = ctx->runtime_snap == NULL;
    if (ctx->engine) dmx_show_engine_destroy(ctx->engine);
    ctx->engine = ne;
    dmx_show_runtime_restore(ctx->engine, ctx->runtime_snap);
    dmx_show_runtime_snap_free(ctx->runtime_snap);
    ctx->runtime_snap = NULL;
    tree_apply_masters(ctx);            /* restores GM/blackout + group masters */
    dmx_show_apply_programmer(ctx->engine);
    ctx->dirty = 0;
    ctx->compile_at_us = -1;
    ctx->compile_now = 0;
    if (ctx->on_compiled) ctx->on_compiled(ctx->cb_opaque, fresh);
    return 0;
}

void tree_poll(tree_ctx_t *ctx, int64_t now_us)
{
    if (!ctx) return;
    ctx->now_us = now_us;
    if (ctx->compile_now ||
        (ctx->compile_at_us >= 0 && now_us >= ctx->compile_at_us)) {
        ctx->compile_at_us = -1;
        ctx->compile_now = 0;
        if (tree_compile(ctx) != 0 && ctx->show && ctx->show->n_fixtures > 0)
            fprintf(stderr, "dmx: compile failed: %s\n",
                    dmx_show_error(ctx->show) ? dmx_show_error(ctx->show) : "unknown error");
    }
}

/* ── empty show ─────────────────────────────────────────────────────── */

int tree_reset(tree_ctx_t *ctx)
{
    dmx_show_runtime_snap_free(ctx->runtime_snap);
    ctx->runtime_snap = NULL;
    if (ctx->engine) { dmx_show_engine_destroy(ctx->engine); ctx->engine = NULL; }
    if (ctx->show) dmx_show_destroy(ctx->show);
    ctx->show = dmx_show_create();
    if (!ctx->show) return -1;
    /* An empty show has no patched fixtures, so there is no engine until
       records arrive. */
    ctx->last_gm = 1.0f;
    ctx->blackout = 0;
    ctx->n_group_master = 0;
    ctx->dirty = 0;
    ctx->revision++;
    ctx->compile_at_us = -1;
    ctx->compile_now = 0;
    ctx->n_tc_cursor = 0;
    return 0;
}

/* ── apply / delete ─────────────────────────────────────────────────── */

int tree_apply(tree_ctx_t *ctx, const char *path, const tree_val_t *v,
               char *err, size_t errcap)
{
    if (errcap) err[0] = 0;
    tree_loc_t L;
    if (!ctx || !v) { snprintf(err, errcap, "no show"); return -1; }
    if (parse_loc(path, &L) < 0) { snprintf(err, errcap, "unknown path %s", path); return -1; }
    int rc = apply_leaf(ctx, &L, v, err, errcap);
    if (rc < 0 && errcap && !err[0]) snprintf(err, errcap, "bad value for %s", path);
    return rc < 0 ? -1 : 0;
}

int tree_delete(tree_ctx_t *ctx, const char *path, char *err, size_t errcap)
{
    if (errcap) err[0] = 0;
    tree_loc_t L;
    if (!ctx) { snprintf(err, errcap, "no show"); return -1; }
    if (parse_loc(path, &L) < 0) { snprintf(err, errcap, "unknown path %s", path); return -1; }
    return do_delete(ctx, &L, err, errcap) < 0 ? -1 : 0;
}

/* Report every auto-follow the engine fired this tick: the host publishes
   the new current cue, so clients stay in sync from state alone. */
static void report_follow(tree_ctx_t *ctx)
{
    if (!ctx || !ctx->engine) return;
    dmx_id_t ids[32];
    float cues[32];
    int n = dmx_show_drain_follow(ctx->engine, ids, cues, 32);
    for (int i = 0; i < n; i++)
        if (ctx->on_current) ctx->on_current(ctx->cb_opaque, ids[i], cues[i]);
}

/* ── timecode scheduler ─────────────────────────────────────────────
   Armed cuelists (tcEnabled) fire their cues from the shared timecode
   clock through the SAME path as a /cuelist/<id>/current write, and the
   host publishes each fire, so clients stay in sync from state alone.

   Cue fire times: a cue's absolute `time` when set (> 0), else derived by
   chaining the previous cue's timings:
       fire(i) = P(i) + delay(i)
       P(0) = 0
       P(i+1) = tc(i+1) > 0 ? tc(i+1)
                            : P(i) + delay(i) + fade(i) + follow(i)
   The cursor caches P(next) so a steady tick is O(1) per cuelist.
   Cursors reset on a re-jam, a model change (revision bump — covers
   arming mid-stream: join-in-progress, no backlog firing) or a clock
   start. */
static double tc_cue_fire(const cuelist_t *cl, int i, double p)
{
    return p + cl->cues[i].delay_sec + (double)cl->tc_offset_sec;
}

/* Advance the cursor past cue `cur->next`, accumulating the chain. Shared
   by the reset skip-ahead and the live firing loop — ONE place so the two
   can never drift. */
static void tc_cursor_advance(const cuelist_t *cl, tc_cursor_t *cur)
{
    const cue_t *c = &cl->cues[cur->next];
    int ni = cur->next + 1;
    cur->pbase = (ni < cl->n_cues && cl->cues[ni].tc_time_sec > 0)
               ? (double)cl->cues[ni].tc_time_sec
               : cur->pbase + c->delay_sec + c->fade_sec + c->auto_follow_sec;
    cur->next = ni;
}

/* Reset every cursor and skip ahead WITHOUT firing (join-in-progress). */
static void tc_reset_cursors(tree_ctx_t *ctx, const dmx_show_t *S, double pos)
{
    ctx->n_tc_cursor = 0;
    for (int i = 0; i < S->n_cuelists; i++) {
        const cuelist_t *cl = &S->cuelists[i];
        if (!cl->tc_enabled || cl->n_cues == 0) continue;
        tc_cursor_t cur = { cl->id, 0,
                            cl->cues[0].tc_time_sec > 0
                                ? (double)cl->cues[0].tc_time_sec : 0.0 };
        while (cur.next < cl->n_cues &&
               tc_cue_fire(cl, cur.next, cur.pbase) <= pos)
            tc_cursor_advance(cl, &cur);
        if (ctx->n_tc_cursor < CAP_CUELISTS)
            ctx->tc_cursor[ctx->n_tc_cursor++] = cur;
    }
    ctx->tc_sched_rev = ctx->revision;
}

/* One frame of the timecode machinery: advance the clock, then fire due
   cues. Called BEFORE the engine tick so fired crossfades start on this
   tick. */
static void tree_timecode_tick(tree_ctx_t *ctx, int64_t now_us)
{
    tc_clock_step(&ctx->tc, now_us);

    dmx_show_t *S = ctx->show;
    if (!S || !ctx->engine) return;

    int running = tc_is_running(&ctx->tc, now_us);
    int reset = ctx->tc.jam                      /* re-jam: adopt, no backlog     */
             || running != ctx->tc_was_running   /* start/stop: fresh arm         */
             || ctx->revision != ctx->tc_sched_rev; /* model edit / re-arm       */
    ctx->tc.jam = 0;
    ctx->tc_was_running = running;
    if (!running) {
        if (reset) tc_reset_cursors(ctx, S, tc_pos(&ctx->tc));
        return;                     /* hold-last-state: nothing fires */
    }
    if (reset) tc_reset_cursors(ctx, S, tc_pos(&ctx->tc));

    double pos = tc_pos(&ctx->tc);
    for (int ci = 0; ci < ctx->n_tc_cursor; ci++) {
        tc_cursor_t *cur = &ctx->tc_cursor[ci];
        int cli = find_cuelist(S, cur->cl_id);
        if (cli < 0 || !S->cuelists[cli].tc_enabled) continue;
        cuelist_t *cl = &S->cuelists[cli];
        while (cur->next < cl->n_cues &&
               tc_cue_fire(cl, cur->next, cur->pbase) <= pos) {
            float cue_id = cl->cues[cur->next].cue_id;
            tree_cuelist_goto(ctx, cl->id, cue_id, 1);
            tc_cursor_advance(cl, cur);
        }
    }
}

/* Fire cuelist `cl_id` into cue `cue_id` — the ONE live goto path, shared
   by the /cuelist/<id>/current write and the timecode scheduler. Caller
   validates the cue exists. */
int tree_cuelist_goto(tree_ctx_t *ctx, dmx_id_t cl_id, float cue_id, int report)
{
    if (!ctx || !ctx->engine) return -1;
    dmx_show_cuelist_goto(ctx->engine, cl_id, cue_id);
    if (report && ctx->on_current) ctx->on_current(ctx->cb_opaque, cl_id, cue_id);
    return 0;
}

void tree_frame(tree_ctx_t *ctx, uint64_t delta_us, int64_t now_us)
{
    if (!ctx) return;
    ctx->now_us = now_us;
    tree_timecode_tick(ctx, now_us);
    if (ctx->engine) dmx_show_tick(ctx->engine, delta_us);
    report_follow(ctx);
    tree_poll(ctx, now_us);
}

void tree_timecode(tree_ctx_t *ctx, tree_tc_t *out)
{
    memset(out, 0, sizeof *out);
    if (!ctx) return;
    const tc_clock_t *tc = &ctx->tc;
    out->source = tc->source == TC_SRC_MTC ? "mtc" : tc->source == TC_SRC_MANUAL ? "manual" : "off";
    out->time = tc_pos(tc);
    tc_hmsf(out->time, tc->fps, &out->h, &out->m, &out->s, &out->f);
    out->fps = (int)(tc->fps + 0.5f);
    out->running = tc_is_running(tc, ctx->now_us);
    out->frame = tc_frame(tc);
}

/* ── lifecycle ─────────────────────────────────────────────────────── */

tree_ctx_t *tree_create(void)
{
    tree_ctx_t *ctx = (tree_ctx_t *)calloc(1, sizeof(tree_ctx_t));
    if (!ctx) return NULL;
    ctx->compile_policy = 50;      /* default: 50 ms debounce */
    ctx->compile_at_us = -1;
    ctx->last_gm = 1.0f;
    tc_clock_init(&ctx->tc);
    if (tree_reset(ctx) != 0) { free(ctx); return NULL; }
    return ctx;
}

void tree_destroy(tree_ctx_t *ctx)
{
    if (!ctx) return;
    if (ctx->engine) dmx_show_engine_destroy(ctx->engine);
    if (ctx->show) dmx_show_destroy(ctx->show);
    dmx_show_runtime_snap_free(ctx->runtime_snap);
    free(ctx);
}
