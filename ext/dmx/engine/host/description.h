/* description.h — what this engine is, carried in the binary (docs/MESH.md "Self-description").
 *
 * The Makefile generates .build/description.c from the extension folder with sdk/node/describe-bundle.mjs: the
 * folder's info (its fingerprint hash), its resolved manifest and its UI files, the same an agent with the folder
 * installed would serve. describe.c answers them, so an agent without the folder can list and admit this engine. */
#ifndef DMX_DESCRIPTION_H
#define DMX_DESCRIPTION_H

#include <stddef.h>

typedef struct {
    const char *path;   /* relative to the extension folder ("panels/dmx.js"); NULL ends the list */
    const char *data;
    size_t      len;
} desc_file_t;

extern const char DESC_ID[];
extern const char DESC_INFO[];       /* JSON: { contract, id, version, hash, kind, caps, urls } */
extern const char DESC_MANIFEST[];   /* JSON: the resolved manifest (panels, locales) */
extern const desc_file_t DESC_FILES[];

/* An extension file: from the folder when the agent gave one (STUDIO_EXTENSION's dir), else the copy carried here
   (a service run with no folder). malloc'd and NUL-terminated, or NULL. */
char *ext_file(const char *rel, size_t *len);

/* Serves <id>/@info, <id>/@manifest and <id>/@ui/<path> (describe.c). Returns 0, or -1. */
int  describe_serve(void);
/* Holds node/<id>/<zid> once the engine is ready: the agents' catalog lists it from that token. */
void describe_ready(void);
void describe_stop(void);

#endif /* DMX_DESCRIPTION_H */
