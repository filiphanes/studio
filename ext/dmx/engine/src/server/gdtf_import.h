/* gdtf_import.h — GDTF fixture-type import (todo/02).
 *
 * POST /import/gdtf hands a .gdtf ZIP body here; this module parses
 * description.xml (via zipread + xmlread) and creates fixture types in
 * the show model (c/dmx_show.h):
 *
 *   · one DMXMode → one fixture type ("<Manufacturer> <Name> <mode>";
 *     single-mode files drop the suffix), so a multi-mode personality
 *     imports every mode as its own patchable type;
 *   · GDTF attribute → our channel family + channel type via the alias
 *     table below; unknown attributes auto-create "<FeatureGroup pretty>"
 *     families + lowercased-attribute channel types, so ANY personality
 *     imports without editing the table;
 *   · Offset length = resolution: 1 address → 8-bit slot, N addresses
 *     with one ChannelFunction → 16-bit slot at the first address,
 *     N addresses with N ChannelFunctions → N 8-bit component slots
 *     (the standard RGB/RGBW encoding);
 *   · ChannelFunction Default ("v/n" DMXValue) → normalized 0..1 slot
 *     default (byte-mirroring semantics: ratio of the full scale);
 *   · named ChannelSets on gobo channels → fixture-type gobo slots
 *     (names only; artwork rides /import/gdtf-media).
 *
 * Deliberate v1 limits, reported as warnings rather than failures:
 * multiple DMXBreaks (only break 1 is read — our footprint model is
 * contiguous), virtual channels (Offset="None"), Geometry/3D (parked
 * for previz, todo/09), Relations, subfixture cells (everything lands
 * on sub_id 0). */
#ifndef DMX_SERVER_GDTF_IMPORT_H
#define DMX_SERVER_GDTF_IMPORT_H

#include <stddef.h>
#include "dmx_show.h"

#define GDTF_IMP_MAX_TYPES   16
#define GDTF_IMP_MAX_WARN     8
#define GDTF_IMP_NAME_CAP    96
#define GDTF_IMP_ERR_CAP    160

typedef struct {
    dmx_id_t ft_id;
    char name[GDTF_IMP_NAME_CAP];
    int n_channels;              /* channel slots written */
} gdtf_imported_t;

typedef struct {
    char manufacturer[GDTF_IMP_NAME_CAP];
    char fixture[GDTF_IMP_NAME_CAP];
    gdtf_imported_t types[GDTF_IMP_MAX_TYPES];
    int n_types;
    char warnings[GDTF_IMP_MAX_WARN][128];   /* skipped channels etc. */
    int n_warnings;
} gdtf_import_result_t;

/** Import fixture types from a .gdtf ZIP image into `S`. `mode` NULL
 *  or "" imports every DMXMode, otherwise just that mode name. Returns
 *  0 when at least one fixture type was created (-1 on hard failure:
 *  bad zip / no description.xml / parse error) with the reason in err.
 *  Soft problems accumulate as warnings in out. */
int gdtf_import(dmx_show_t *S,
                const unsigned char *zip, size_t len,
                const char *mode,
                gdtf_import_result_t *out,
                char *err, size_t errcap);

#endif /* DMX_SERVER_GDTF_IMPORT_H */
