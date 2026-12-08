/* media.c — see media.h. Small, dependency-free: sanitize + fwrite.
 * The store directory is created lazily by media_init() at boot; saves
 * fail cleanly if it vanished (disk full, read-only fs) rather than
 * half-writing. */
#include "media.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>

#define MEDIA_NAME_MAX 96          /* sanitized basename cap (before NUL) */

/* Store directory, set once by media_init() ("<web_root>/media"). */
static char s_dir[256] = "webapp/media";

/* Optional writer (media_set_writer): when set, saves go through it
   instead of fopen, and URLs start with its prefix. */
static media_writer_fn s_writer = NULL;
static void *s_writer_opaque = NULL;
static char s_url_prefix[64] = "/media/";

void media_set_writer(media_writer_fn fn, void *opaque, const char *url_prefix)
{
    s_writer = fn;
    s_writer_opaque = opaque;
    snprintf(s_url_prefix, sizeof s_url_prefix, "%s", url_prefix && *url_prefix ? url_prefix : "/media/");
}

static const char *const MEDIA_EXTS[] = {
    ".png", ".svg", ".jpg", ".jpeg", ".gif", ".webp", NULL,
};

int media_init(const char *web_root)
{
    const char *env = getenv("MEDIA_DIR");   /* ESP32/SD: store anywhere */
    if (env && *env) {
        snprintf(s_dir, sizeof s_dir, "%s", env);
    } else if (web_root && *web_root) {
        snprintf(s_dir, sizeof s_dir, "%s/media", web_root);
    }
    return mkdir(s_dir, 0755) == 0 || errno == EEXIST ? 0 : -1;
}

const char *media_dir(void)
{
    return s_dir;
}

int media_ext_ok(const char *name)
{
    if (!name) return 0;
    const char *dot = strrchr(name, '.');
    if (!dot || dot == name) return 0;
    for (int i = 0; MEDIA_EXTS[i]; i++) {
        const char *e = MEDIA_EXTS[i];
        size_t le = strlen(e), ln = strlen(dot);
        if (ln != le) continue;
        int ok = 1;
        for (size_t k = 0; k < le; k++) {
            char a = dot[k], b = e[k];
            if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
            if (a != b) { ok = 0; break; }
        }
        if (ok) return 1;
    }
    return 0;
}

/** Shared sanitizer core: strip dirs → keep ident chars → collapse
 *  repeats → drop leading dots/underscores → length cap. Returns the
 *  sanitized basename length or -1 when nothing survives. */
static int is_ident_(int c)
{
    return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
           (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_';
}

static int sanitize_core(const char *in, char *out, size_t cap)
{
    if (!in || !out || cap < 4) return -1;
    const char *base = in;
    for (const char *p = in; *p; p++)
        if (*p == '/' || *p == '\\') base = p + 1;      /* last path seg */
    size_t n = 0;
    int prev_us = 0;
    for (const char *p = base; *p && n < cap - 1; p++) {
        char c = is_ident_(*p) ? *p : '_';
        if (c == '_' && prev_us) continue;               /* collapse */
        prev_us = (c == '_');
        out[n++] = c;
    }
    out[n] = '\0';
    /* leading dots/underscores hide files or look like junk — trim */
    size_t off = 0;
    while (out[off] == '.' || out[off] == '_') off++;
    if (off) memmove(out, out + off, n - off + 1);
    return strlen(out) > 0 ? (int)strlen(out) : -1;
}
/* local ident test shared by the core (kept static; media.h stays lean) */
int media_sanitize(const char *in, char *out, size_t cap)
{
    if (sanitize_core(in, out, cap) < 0) return -1;
    if (strlen(out) > MEDIA_NAME_MAX) return -1;
    return media_ext_ok(out) ? 0 : -1;               /* ext required, kept */
}

int media_sanitize_prefix(const char *in, char *out, size_t cap)
{
    return sanitize_core(in, out, cap);
}

static int save_under(const char *fname, const char *data, size_t len,
                      char *out_url, size_t urlcap)
{
    if (strlen(fname) > MEDIA_NAME_MAX) return -1;
    if (s_writer) {
        if (s_writer(s_writer_opaque, fname, data, len) != 0) return -1;
        snprintf(out_url, urlcap, "%s%s", s_url_prefix, fname);
        return 0;
    }
    char path[512];
    snprintf(path, sizeof path, "%s/%s", s_dir, fname);
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    size_t w = fwrite(data, 1, len, f);
    fclose(f);
    if (w != len) { remove(path); return -1; }
    snprintf(out_url, urlcap, "/media/%s", fname);
    return 0;
}

int media_save(const char *data, size_t len, const char *name,
               char *out_url, size_t urlcap)
{
    char safe[MEDIA_URL_CAP];
    if (!data || !len || len > MEDIA_MAX_BYTES) return -1;
    if (media_sanitize(name, safe, sizeof safe) < 0) return -1;
    return save_under(safe, data, len, out_url, urlcap);
}

int media_save_prefixed(const char *prefix, const char *name,
                        const char *data, size_t len,
                        char *out_url, size_t urlcap)
{
    char safe[MEDIA_URL_CAP], pfx[64];
    if (!data || !len || len > MEDIA_MAX_BYTES) return -1;
    if (media_sanitize_prefix(prefix, pfx, sizeof pfx) < 0) return -1;
    if (media_sanitize(name, safe, sizeof safe) < 0) return -1;
    char combined[MEDIA_URL_CAP];
    snprintf(combined, sizeof combined, "%s-%s", pfx, safe);
    return save_under(combined, data, len, out_url, urlcap);
}
