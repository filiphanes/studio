/* description.h — what this engine is, carried in the binary (docs/MESH.md "Self-description").
 *
 * The Makefile generates .build/description.c from the extension's manifest.json with sdk/node/describe-bundle.mjs
 * --c. describe.c answers it, so an agent without the folder can list and admit this engine. The UI is not carried,
 * named or counted in the hash: an agent with the folder serves it, and an edit of it needs no build. */
#ifndef DMX_DESCRIPTION_H
#define DMX_DESCRIPTION_H

#include <stddef.h>

extern const char DESC_ID[];
extern const char DESC_INFO[];       /* JSON: { contract, id, version, hash, kind, caps, urls } */
extern const char DESC_MANIFEST[];   /* JSON: the manifest, with no panels, locales or layouts */

/* A file of the extension folder the agent gave (STUDIO_EXTENSION's dir): malloc'd and NUL-terminated, or NULL
   (no folder: a service run). */
char *ext_file(const char *rel, size_t *len);

/* Serves <id>/@info and <id>/@manifest (describe.c). Returns 0, or -1. */
int  describe_serve(void);
/* Holds node/<id>/<zid> once the engine is ready: the agents' catalog lists it from that token. */
void describe_ready(void);
void describe_stop(void);

#endif /* DMX_DESCRIPTION_H */
