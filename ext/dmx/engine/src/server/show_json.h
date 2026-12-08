#ifndef DMX_SERVER_SHOW_JSON_H
#define DMX_SERVER_SHOW_JSON_H

/*
 * show_json.h — JSON documents for the operator console (server layer).
 *
 * The show MODEL (c/dmx_show.c) owns storage, compile and live controls
 * only; serializing it for the browser is the server's concern, so the
 * JSON writers live here (c/server/show_json.c), fed through the
 * model's public API + the shared storage header (dmx_show_internal.h).
 * The browser console fetches these over HTTP (/show, /runtime).
 */

#include "dmx_show.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Whole-show model as one JSON document (fixtures, fixture types,
   channel types, groups, cuelists+cues, effects, programmer) so a
   client can render an operator console. malloc'd; caller frees. */
char *dmx_show_manifest_json(const dmx_show_t *s);

/* Live engine state as JSON (grand master, group masters, engine clock,
   per-cuelist active cue + level, per-effect size, programmer) so a
   mirror client can start faithful. `s` is the show the engine was
   compiled from (programmer + cue ids live in the model). malloc'd;
   caller frees. */
char *dmx_show_runtime_state_json(const dmx_show_engine_t *se,
                                  const dmx_show_t *s);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SERVER_SHOW_JSON_H */