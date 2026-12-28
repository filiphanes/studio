/* tree.c — see tree.h: lifecycle, compile policy and runtime preservation, masters, the timecode clock and its cue
 * scheduler, and the reports of what the engine did by itself. */

#include "tree.h"
#include "dmx_show_internal.h"
#include "tc_clock.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { dmx_id_t group_id; float level; } tree_master_t;

/* Timecode scheduler cursor: per armed cuelist, the index of the next cue
   to fire and the chained timing base P. Reset on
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

/* Reapply every master (GM/blackout + per-group) to the current engine —
   after every recompile, and on any live master write. */
static void apply_masters(tree_ctx_t *ctx)
{
    if (!ctx->engine) return;
    dmx_show_grand_master(ctx->engine, ctx->blackout ? 0.0f : ctx->last_gm);
    for (int i = 0; i < ctx->n_group_master; i++)
        dmx_show_group_master(ctx->engine, ctx->group_master[i].group_id,
                              ctx->group_master[i].level);
}

/* ── structural change bookkeeping ─────────────────────────────────── */

void tree_mark_structural(tree_ctx_t *ctx)
{
    ctx->dirty = 1;
    ctx->revision++;
    /* This destroys the engine EAGERLY, so the live state must be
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
int tree_revision(tree_ctx_t *ctx) { return ctx ? ctx->revision : 0; }
dmx_show_t *tree_show(tree_ctx_t *ctx) { return ctx ? ctx->show : NULL; }
dmx_show_engine_t *tree_engine(tree_ctx_t *ctx) { return ctx ? ctx->engine : NULL; }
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
       tree_mark_structural, before the old engine was destroyed (or here, for a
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
    apply_masters(ctx);            /* restores GM/blackout + group masters */
    dmx_show_apply_programmer(ctx->engine);
    ctx->dirty = 0;
    ctx->compile_at_us = -1;
    ctx->compile_now = 0;
    if (ctx->on_compiled) ctx->on_compiled(ctx->cb_opaque, fresh);
    /* What was put back takes 1 us to be there (dmx_show_cuelist_snap): it passes here, or the first frame, which may
       come within the same microsecond, would be dark. */
    if (fresh) dmx_show_tick(ctx->engine, 1);
    return 0;
}

static void poll_compile(tree_ctx_t *ctx, int64_t now_us)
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

static int reset_show(tree_ctx_t *ctx)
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

/* ── masters ────────────────────────────────────────────────────────── */

void tree_set_grand_master(tree_ctx_t *ctx, float level)
{
    ctx->last_gm = level < 0 ? 0 : level > 1 ? 1 : level;
    apply_masters(ctx);
}

void tree_set_blackout(tree_ctx_t *ctx, int on)
{
    ctx->blackout = on;
    apply_masters(ctx);
}

int tree_set_group_master(tree_ctx_t *ctx, dmx_id_t group, float level)
{
    int i = 0;
    while (i < ctx->n_group_master && ctx->group_master[i].group_id != group) i++;
    if (i >= CAP_GROUPS) return -1;
    if (i == ctx->n_group_master) ctx->n_group_master++;
    ctx->group_master[i] = (tree_master_t){ group, level };    /* clamped by the engine */
    apply_masters(ctx);
    return 0;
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
   clock, and the host publishes each fire, so clients stay in sync from state alone.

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
            dmx_show_cuelist_goto(ctx->engine, cl->id, cue_id);
            if (ctx->on_current) ctx->on_current(ctx->cb_opaque, cl->id, cue_id);
            tc_cursor_advance(cl, cur);
        }
    }
}

void tree_tc_source(tree_ctx_t *ctx, const char *source)
{
    tc_clock_t *tc = &ctx->tc;
    tc_source_t src = !strcmp(source, "mtc") ? TC_SRC_MTC : !strcmp(source, "manual") ? TC_SRC_MANUAL : TC_SRC_OFF;
    if (src == tc->source) return;
    tc->source = src;
    tc->running = 0;
    tc->started = 0;
    tc->qf_seen = 0;
    memset(tc->qf_val, 0, sizeof tc->qf_val);
}

void tree_tc_fps(tree_ctx_t *ctx, float fps)
{
    fps = (float)(int)(fps + 0.5f);
    ctx->tc.fps = fps < 1 ? 1 : fps > 120 ? 120 : fps;
}

int tree_tc_run(tree_ctx_t *ctx, int on)
{
    if (on && ctx->tc.source != TC_SRC_MANUAL) return -1;
    ctx->tc.running = on;
    if (on) ctx->tc.sync_us = ctx->now_us;    /* start from here */
    return 0;
}

/* Seconds → h:m:s:f at the current rate (jam-guarded). */
void tree_tc_seek(tree_ctx_t *ctx, float seconds)
{
    tc_clock_t *tc = &ctx->tc;
    double pos = seconds < 0 ? 0 : seconds;
    float fps = tc->fps > 0 ? tc->fps : 30.0f;
    long long whole = (long long)pos;
    int f = (int)((pos - (double)whole) * fps + 1e-6);
    if (f >= (int)fps) f = (int)fps - 1;
    int h = (int)(whole / 3600), m = (int)((whole / 60) % 60), sec = (int)(whole % 60);
    if (h > 23) h = 23;
    /* an external decoder seeking the clock arms it (paused manual
       free-run); qf streams auto-arm to mtc in tc_qf */
    int was_off = tc->source == TC_SRC_OFF;
    tc_set_hmsf(tc, h, m, sec, f, -1.0f, ctx->now_us);
    if (was_off) tc->source = TC_SRC_MANUAL;
}

void tree_tc_qf(tree_ctx_t *ctx, uint8_t byte) { tc_qf(&ctx->tc, byte, ctx->now_us); }

void tree_frame(tree_ctx_t *ctx, uint64_t delta_us, int64_t now_us)
{
    if (!ctx) return;
    ctx->now_us = now_us;
    tree_timecode_tick(ctx, now_us);
    if (ctx->engine) dmx_show_tick(ctx->engine, delta_us);
    report_follow(ctx);
    poll_compile(ctx, now_us);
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
    if (reset_show(ctx) != 0) { free(ctx); return NULL; }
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
