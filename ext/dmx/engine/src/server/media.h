/* media.h — the server-side media store for operator artwork.
 *
 * Fixture-type thumbnails/photos and gobo images live as plain files
 * under webapp/media/ (the static web root), so the existing mongoose
 * static handler serves them at /media/<name> with zero serving code —
 * and the console's service worker caches them stale-while-revalidate
 * like any other shell asset. The store is intentionally DUMB: files are
 * content-addressed by nothing, overwrite-by-name, never deleted by the
 * server (operators clean up by hand). Show-model objects reference
 * media by URL string leaves (/fixture_type/N/image,
 * /fixture_type/N/gobos/i/image), so a show replayed on another server
 * simply misses its media until the files are copied along.
 */
#ifndef DMX_SERVER_MEDIA_H
#define DMX_SERVER_MEDIA_H

#include <stddef.h>

#define MEDIA_MAX_BYTES   (2u * 1024u * 1024u)  /* 2 MB per image          */
#define MEDIA_URL_CAP     160                    /* "/media/" + name       */

/* Point the store at "<web_root>/media" — or at $MEDIA_DIR when that
 * env var is set (ESP32/SD deployment: keep the web root in flash,
 * put artwork on a mounted card; server.c then serves /media/<name>
 * explicitly from this directory instead of relying on the static
 * handler). Created with mkdir -p semantics. Call once at boot with
 * the resolved static web root ("webapp" or "../webapp" — server.c
 * already normalizes it). Returns 0 on ok, -1 if the directory cannot
 * be created. */
int media_init(const char *web_root);

/* Route saves through `fn` (e.g. an upload to a file server) instead of
 * the local directory; URLs become "<url_prefix><name>". fn returns 0 on
 * ok. NULL restores the local store. */
typedef int (*media_writer_fn)(void *opaque, const char *name,
                               const char *data, size_t len);
void media_set_writer(media_writer_fn fn, void *opaque, const char *url_prefix);

/* The store directory as resolved by media_init() (static lifetime). */
const char *media_dir(void);

/* True when `name` ends with an allowed image extension (.png .svg
 * .jpg .jpeg .gif .webp — case-insensitive). */
int media_ext_ok(const char *name);

/** Sanitize an operator/file-supplied filename into a safe basename:
 *  strip directories, keep [A-Za-z0-9._-] (others → '_'), collapse
 *  repeats, drop leading dots, enforce length + extension whitelist.
 *  Returns 0 and writes `out` (NUL-terminated) on ok, -1 otherwise. */
int media_sanitize(const char *in, char *out, size_t cap);

/** Sanitize a prefix (manufacturer/fixture names from GDTF): same rules
 *  minus the extension requirement; empty result fails. */
int media_sanitize_prefix(const char *in, char *out, size_t cap);

/** Save bytes under `name` (sanitized first). Returns 0 and the served
 *  URL ("/media/<name>") in out_url on ok, -1 otherwise. Overwrites an
 *  existing file of the same name (deterministic URLs). */
int media_save(const char *data, size_t len, const char *name,
               char *out_url, size_t urlcap);

/** Save with a "<prefix>-" name prefix (GDTF extraction namespaces each
 *  fixture's artwork so two fixture files never collide). */
int media_save_prefixed(const char *prefix, const char *name,
                        const char *data, size_t len,
                        char *out_url, size_t urlcap);

#endif /* DMX_SERVER_MEDIA_H */
