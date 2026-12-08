/* gdtf_media.h — extract embedded artwork from a .gdtf package.
 *
 * A .gdtf file is a ZIP whose description.xml references images stored
 * inside the package (GDTF 1.2 spec):
 *   • FixtureType Thumbnail="name"  — extension-less; "<name>.png" or
 *     ".svg"/".jpg" at the ZIP ROOT (the fixture's library thumbnail);
 *   • <Wheel Name="…"><Slot Name="…" MediaFileName="name"/> … — gobo
 *     PNGs (extension-less attribute) under "wheels/" in the ZIP.
 * (Older 1.0/1.1 files spell the slot element <WheelSlot>; both are
 * accepted.)
 *
 * This module pulls those files out into the media store
 * (server/media.{h,c}) namespaced by a per-fixture prefix so two GDTF
 * files never collide, and reports what it found. It deliberately does
 * NOT import the fixture definition itself — that is todo/02
 * (attribute tables, DMX modes); this is the artwork half.
 */
#ifndef DMX_SERVER_GDTF_MEDIA_H
#define DMX_SERVER_GDTF_MEDIA_H

#include <stddef.h>

#define GDTF_ERR_CAP     160
#define GDTF_MAX_WHEELS   8
#define GDTF_MAX_SLOTS   32       /* per wheel */
#define GDTF_NAME_CAP    64
#define GDTF_URL_CAP     MEDIA_URL_CAP
#include "media.h"

typedef struct {
    char name[GDTF_NAME_CAP];
    char url[GDTF_URL_CAP];      /* empty = image missing from package */
} gdtf_slot_t;

typedef struct {
    char name[GDTF_NAME_CAP];
    int n_slots;
    gdtf_slot_t slots[GDTF_MAX_SLOTS];
} gdtf_wheel_t;

typedef struct {
    char manufacturer[GDTF_NAME_CAP];
    char fixture[GDTF_NAME_CAP];
    char thumbnail[GDTF_URL_CAP];        /* empty = none found */
    int n_wheels;
    gdtf_wheel_t wheels[GDTF_MAX_WHEELS];
} gdtf_media_result_t;

/** Extract all referenced artwork from a .gdtf ZIP image. Files are
 *  saved to the media store as "<prefix>-<wheel>-<slot>.png" /
 *  "<prefix>-<thumb>.png" (prefix sanitized here — pass the raw
 *  "manufacturer-fixture" string). Missing images leave url "" in the
 *  result rather than failing: packages with partial artwork still
 *  import what they have. Returns 0 on ok (even with missing files),
 *  -1 on structural failure (bad zip / no description.xml), with the
 *  reason in err. */
int gdtf_extract_media(const unsigned char *buf, size_t len,
                       const char *prefix,
                       gdtf_media_result_t *out,
                       char *err, size_t errcap);

#endif /* DMX_SERVER_GDTF_MEDIA_H */
