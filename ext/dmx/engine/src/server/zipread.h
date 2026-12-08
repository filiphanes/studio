/* zipread.h — minimal ZIP archive reader shared by the GDTF modules.
 *
 * Central-directory walk (EOCD → entries); stored (method 0) and
 * deflated (method 8) entries only — the two methods every GDTF tool
 * writes. Inflation uses vendored puff.c (deps/puff.{c,h}, zlib
 * license): it decodes raw DEFLATE streams, which is exactly what a
 * ZIP entry body is. CRCs are not verified (artwork + descriptions,
 * not control data). Extracted from gdtf_media.c when the fixture
 * importer (todo/02) needed the same walk. */
#ifndef DMX_SERVER_ZIPREAD_H
#define DMX_SERVER_ZIPREAD_H

#include <stddef.h>

/* One decompressed entry. `data` points into the source buffer for
 * stored entries and into a malloc'd inflate buffer (owned=1) for
 * deflated ones; zip_entry_free() releases owned memory only. */
typedef struct {
    const unsigned char *data;
    size_t len;
    int owned;
} zip_entry_t;

void zip_entry_free(zip_entry_t *e);

/** Locate + decompress entry `name` ("/"-separated, case-sensitive).
 *  Returns 0 and fills e on hit, -1 on miss/error. */
int zip_read_entry(const unsigned char *buf, size_t len,
                   const char *name, zip_entry_t *e);

#endif /* DMX_SERVER_ZIPREAD_H */
