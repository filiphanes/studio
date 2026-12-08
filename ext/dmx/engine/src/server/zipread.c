/* zipread.c — see zipread.h. The walk was originally written inside
 * gdtf_media.c; it moved here verbatim (plus the header) when the
 * fixture importer joined. */
#include "zipread.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "deps/puff.h"

/* ── little-endian readers ─────────────────────────────────────────── */
static unsigned rd16(const unsigned char *p) { return p[0] | (unsigned)p[1] << 8; }
static unsigned rd32(const unsigned char *p)
{
    return p[0] | (unsigned)p[1] << 8 | (unsigned)p[2] << 16 | (unsigned)p[3] << 24;
}

void zip_entry_free(zip_entry_t *e)
{
    if (e && e->owned) free((void *)e->data);
    if (e) { e->data = NULL; e->len = 0; e->owned = 0; }
}

int zip_read_entry(const unsigned char *buf, size_t len,
                   const char *name, zip_entry_t *e)
{
    if (e) { e->data = NULL; e->len = 0; e->owned = 0; }
    if (!e || len < 22 || !buf) return -1;

    /* find End Of Central Directory: scan back over the possible zip64
       resolver + comment area (GDTF files have no comment; 64 KB covers
       any stray bytes) */
    size_t max_scan = len > 66000 ? 66000 : len;
    const unsigned char *eocd = NULL;
    for (size_t k = 0; k + 22 <= max_scan; k++) {
        const unsigned char *p = buf + len - 22 - k;
        if (rd32(p) == 0x06054b50u) { eocd = p; break; }
    }
    if (!eocd) return -1;

    unsigned n_entries = rd16(eocd + 10);
    unsigned cd_off   = rd32(eocd + 16);
    if ((size_t)cd_off >= len) return -1;

    const unsigned char *p = buf + cd_off;
    for (unsigned i = 0; i < n_entries; i++) {
        if ((size_t)(p - buf) + 46 > len || rd32(p) != 0x02014b50u) return -1;
        unsigned method = rd16(p + 10);
        unsigned csize  = rd32(p + 20);
        unsigned usize  = rd32(p + 24);
        unsigned nlen   = rd16(p + 28);           /* central name length */
        unsigned elen   = rd16(p + 30);
        unsigned clen   = rd16(p + 32);
        unsigned lho    = rd32(p + 42);
        const char *ename = (const char *)(p + 46);
        p = p + 46 + nlen + elen + clen;

        if (strlen(name) == nlen && memcmp(ename, name, nlen) == 0) {
            /* local file header: its own name/extra lengths are
               authoritative (they may differ from central) */
            if ((size_t)lho + 30 > len || rd32(buf + lho) != 0x04034b50u) return -1;
            unsigned ln_nlen = rd16(buf + lho + 26);
            unsigned ln_elen = rd16(buf + lho + 28);
            size_t doff = (size_t)lho + 30 + ln_nlen + ln_elen;
            if (doff + csize > len) return -1;
            if (method == 0) {
                e->data = buf + doff;
                e->len = csize;
                return 0;
            }
            if (method != 8) return -1;            /* bzip2/lzma: unsupported */
            unsigned char *out = malloc(usize ? usize : 1);
            if (!out) return -1;
            unsigned long outlen = usize;          /* in/out: buffer capacity */
            unsigned long inlen = csize;           /* in/out: input available */
            int rc = puff(out, &outlen, buf + doff, &inlen);
            if (rc != 0) { free(out); return -1; }
            e->data = out;
            e->len = outlen;
            e->owned = 1;
            return 0;
        }
    }
    return -1;                                      /* no such entry */
}
