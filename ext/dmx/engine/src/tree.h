#ifndef DMX_SERVER_TREE_H
#define DMX_SERVER_TREE_H

/*
 * tree — the path-addressed apply layer between a host transport and the
 * show model (dmx_show.h) + its compiled engine.
 *
 * Every show attribute has a path ("/fixture/5/address",
 * "/cuelist/1/cues/2.5/values/<fixture>/<sub>/<channel type>",
 * "/master/grand", "/timecode/source", …). A host applies one typed value
 * per path (tree_apply) or removes an object/list item (tree_delete); the
 * layer creates missing objects with their defaults, keeps the compile
 * policy (structural edits recompile on a debounce), preserves the live
 * runtime across recompiles, owns the grand master, blackout and group
 * masters, and runs the timecode clock + its cue scheduler.
 *
 * What the engine changes by itself (an auto-follow or a timecode-fired
 * cue) is reported through the `current` callback so the host can publish
 * it; a host write of /cuelist/<id>/current is NOT reported back.
 *
 * This was the OSC protocol layer of dmx-engine (osc_proto & co.); the OSC
 * wire, listeners, OSC Query and snapshots are gone.
 */

#include "dmx_show.h"
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct tree_ctx tree_ctx_t;

/* One typed value written to a path. */
typedef enum { TREE_BOOL, TREE_INT, TREE_NUM, TREE_STR } tree_type_t;
typedef struct {
    tree_type_t t;
    int         b;     /* TREE_BOOL */
    long long   i;     /* TREE_INT  */
    double      f;     /* TREE_NUM  */
    const char *s;     /* TREE_STR (NUL-terminated) */
} tree_val_t;

static inline tree_val_t tree_bool(int b)          { tree_val_t v = { TREE_BOOL, b ? 1 : 0, 0, 0, NULL }; return v; }
static inline tree_val_t tree_int(long long i)     { tree_val_t v = { TREE_INT, 0, i, (double)i, NULL }; return v; }
static inline tree_val_t tree_num(double f)        { tree_val_t v = { TREE_NUM, 0, (long long)f, f, NULL }; return v; }
static inline tree_val_t tree_str(const char *s)   { tree_val_t v = { TREE_STR, 0, 0, 0, s }; return v; }

tree_ctx_t *tree_create(void);
void        tree_destroy(tree_ctx_t *ctx);

/* Replace the show with an empty one (engine, masters and timecode reset). */
int  tree_reset(tree_ctx_t *ctx);

/* Apply one value at `path`. 0 ok, -1 refused (reason in err). */
int  tree_apply(tree_ctx_t *ctx, const char *path, const tree_val_t *v,
                char *err, size_t errcap);
/* Delete the object or list item at `path` (an object root, a list slot,
   a value triple, a programmer value). 0 ok, -1 refused. */
int  tree_delete(tree_ctx_t *ctx, const char *path, char *err, size_t errcap);

/* Compile policy: ms debounce (> 0), 0 = eager (after the next frame),
   -1 = manual (tree_compile only). Default 50 ms. */
void tree_set_compile_policy(tree_ctx_t *ctx, int ms);
/* Recompile now (keeps the runtime). 0 ok, -1 failed (the old engine keeps
   running; an empty show has no engine and also returns -1). */
int  tree_compile(tree_ctx_t *ctx);
int  tree_dirty(tree_ctx_t *ctx);        /* a structural edit awaits a compile */
int  tree_revision(tree_ctx_t *ctx);     /* bumped on every model change      */
/* Structural edit made outside tree_apply (the GDTF import): recompile on
   the policy, bump the revision. */
void tree_mark_structural(tree_ctx_t *ctx);

dmx_show_t        *tree_show(tree_ctx_t *ctx);
dmx_show_engine_t *tree_engine(tree_ctx_t *ctx);

/* Advance one frame: timecode clock + scheduler, the engine tick, the
   auto-follow reports and the compile-policy poll. `now_us` is a
   monotonic µs clock. */
void tree_frame(tree_ctx_t *ctx, uint64_t delta_us, int64_t now_us);
/* The compile-policy timer alone (no engine advance). */
void tree_poll(tree_ctx_t *ctx, int64_t now_us);

/* The engine moved a cuelist by itself (auto-follow, chaser, timecode):
   cue_id is the new active cue. */
typedef void (*tree_current_fn)(void *opaque, dmx_id_t cuelist, float cue_id);
/* A compile replaced the engine; `fresh` = there was no engine before, so
   the live state could not be carried over (re-apply live values). */
typedef void (*tree_compiled_fn)(void *opaque, int fresh);
void tree_set_callbacks(tree_ctx_t *ctx, tree_current_fn on_current,
                        tree_compiled_fn on_compiled, void *opaque);

/* Grand master as the operator set it, and blackout (zero output without
   moving the grand master). */
float tree_grand_master(tree_ctx_t *ctx);
int   tree_blackout(tree_ctx_t *ctx);

/* Timecode readback for the host's live record. */
typedef struct {
    const char *source;     /* "off" | "mtc" | "manual" */
    double time;            /* seconds */
    int h, m, s, f, fps, running;
    int64_t frame;          /* the displayed frame number (change detection) */
} tree_tc_t;
void tree_timecode(tree_ctx_t *ctx, tree_tc_t *out);

/* Media attachment for the GDTF import: the fixture-type thumbnail and
   appended gobo slots (display metadata, no recompile). 0 ok, -1 err. */
int tree_ft_set_image(tree_ctx_t *ctx, dmx_id_t ft_id, const char *url,
                      char *err, size_t errcap);
int tree_ft_add_gobo(tree_ctx_t *ctx, dmx_id_t ft_id, const char *name,
                     const char *url, char *err, size_t errcap);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SERVER_TREE_H */
