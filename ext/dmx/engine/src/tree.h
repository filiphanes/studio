#ifndef DMX_SERVER_TREE_H
#define DMX_SERVER_TREE_H

/*
 * tree — keeps a show model (dmx_show.h) and its compiled engine together.
 *
 * The host edits the model itself (tree_show) and says what kind of edit it
 * was: a structural one recompiles on the compile policy (a debounce) with
 * the live runtime kept, any other only counts as a change. The masters
 * (grand, blackout, per group) and the timecode clock with its cue scheduler
 * live here, since they outlast a compiled engine.
 *
 * What the engine changes by itself (an auto-follow or a timecode-fired
 * cue) is reported through the `current` callback so the host can publish it.
 */

#include "dmx_show.h"
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct tree_ctx tree_ctx_t;

tree_ctx_t *tree_create(void);
void        tree_destroy(tree_ctx_t *ctx);

/* Compile policy: ms debounce (> 0), 0 = eager (after the next frame),
   -1 = manual (tree_compile only). Default 50 ms. */
void tree_set_compile_policy(tree_ctx_t *ctx, int ms);
/* Recompile now (keeps the runtime). 0 ok, -1 failed (the old engine keeps
   running; an empty show has no engine and also returns -1). */
int  tree_compile(tree_ctx_t *ctx);
int  tree_dirty(tree_ctx_t *ctx);        /* a structural edit awaits a compile */
int  tree_revision(tree_ctx_t *ctx);     /* bumped on every model change      */
/* A structural edit of the model: drops the engine (its runtime is kept) and
   recompiles on the policy. */
void tree_mark_structural(tree_ctx_t *ctx);
/* An edit that the compiled engine does not read (names, cue times). */
void tree_mark_dirty(tree_ctx_t *ctx);

dmx_show_t        *tree_show(tree_ctx_t *ctx);
dmx_show_engine_t *tree_engine(tree_ctx_t *ctx);

/* Advance one frame: timecode clock + scheduler, the engine tick, the
   auto-follow reports and the compile-policy poll. `now_us` is a
   monotonic µs clock. */
void tree_frame(tree_ctx_t *ctx, uint64_t delta_us, int64_t now_us);

/* The engine moved a cuelist by itself (auto-follow, chaser, timecode):
   cue_id is the new active cue. */
typedef void (*tree_current_fn)(void *opaque, dmx_id_t cuelist, float cue_id);
/* A compile replaced the engine; `fresh` = there was no engine before, so
   the live state could not be carried over (re-apply live values). */
typedef void (*tree_compiled_fn)(void *opaque, int fresh);
void tree_set_callbacks(tree_ctx_t *ctx, tree_current_fn on_current,
                        tree_compiled_fn on_compiled, void *opaque);

/* The grand master as the operator set it, blackout (zero output without
   moving the grand master) and the group masters (-1: too many). */
void tree_set_grand_master(tree_ctx_t *ctx, float level);
void tree_set_blackout(tree_ctx_t *ctx, int on);
int  tree_blackout(tree_ctx_t *ctx);
int  tree_set_group_master(tree_ctx_t *ctx, dmx_id_t group, float level);

/* The timecode clock: its source ("off" | "mtc" | "manual"), rate, position in
   seconds, whether it runs (-1: only a manual one is started), and one MTC
   quarter-frame byte (which arms a clock that is off). */
void tree_tc_source(tree_ctx_t *ctx, const char *source);
void tree_tc_fps(tree_ctx_t *ctx, float fps);
void tree_tc_seek(tree_ctx_t *ctx, float seconds);
int  tree_tc_run(tree_ctx_t *ctx, int on);
void tree_tc_qf(tree_ctx_t *ctx, uint8_t byte);

/* Timecode readback for the host's live record. */
typedef struct {
    const char *source;     /* "off" | "mtc" | "manual" */
    double time;            /* seconds */
    int h, m, s, f, fps, running;
    int64_t frame;          /* the displayed frame number (change detection) */
} tree_tc_t;
void tree_timecode(tree_ctx_t *ctx, tree_tc_t *out);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SERVER_TREE_H */
