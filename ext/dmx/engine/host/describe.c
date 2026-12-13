/* describe.c — the engine describing itself (docs/MESH.md "Self-description"): <id>/@info, <id>/@manifest and
 * <id>/@ui/<path> from the data the build put in the binary (description.h), and the token node/<id>/<zid>.
 *
 * The answers are constant, so they are given in the Zenoh callback, not through the main thread's queue: an
 * agent can list this engine while it replays its keys, and even while it stays inert. */
#include "host.h"
#include "description.h"

#include <stdlib.h>
#include <string.h>

static z_owned_queryable_t g_q[3];
static int g_nq;
static z_owned_liveliness_token_t g_node;
static int g_have_node;

static void reply(const z_loaned_query_t *q, const char *data, size_t len, const z_loaned_encoding_t *encoding)
{
    z_owned_bytes_t payload;
    z_bytes_from_static_buf(&payload, (const uint8_t *)data, len);
    z_owned_encoding_t enc;
    z_encoding_clone(&enc, encoding);
    z_query_reply_options_t opts;
    z_query_reply_options_default(&opts);
    opts.encoding = z_move(enc);
    if (z_query_reply(q, z_query_keyexpr(q), z_move(payload), &opts) < 0) LOG("describe: reply failed");
}

static void reply_missing(const z_loaned_query_t *q, const char *rel)
{
    char msg[300];
    snprintf(msg, sizeof msg, "%s not found", rel);
    z_owned_bytes_t payload;
    z_bytes_copy_from_str(&payload, msg);
    z_query_reply_err_options_t opts;
    z_query_reply_err_options_default(&opts);
    if (z_query_reply_err(q, z_move(payload), &opts) < 0) LOG("describe: error reply failed");
}

static void on_query(z_loaned_query_t *q, void *arg)
{
    (void)arg;
    z_view_string_t ks;
    z_keyexpr_as_view_string(z_query_keyexpr(q), &ks);
    char key[512];
    size_t n = z_string_len(z_loan(ks));
    if (n >= sizeof key) { reply_missing(q, "key"); return; }
    memcpy(key, z_string_data(z_loan(ks)), n);
    key[n] = 0;
    const char *local = key;
    size_t nl = strlen(H.ns);
    if (nl && !strncmp(key, H.ns, nl) && key[nl] == '/') local += nl + 1;
    size_t il = strlen(DESC_ID);
    if (strncmp(local, DESC_ID, il) || local[il] != '/') { reply_missing(q, local); return; }
    const char *rest = local + il + 1;
    if (!strcmp(rest, "@info")) { reply(q, DESC_INFO, strlen(DESC_INFO), z_encoding_application_json()); return; }
    if (!strcmp(rest, "@manifest")) { reply(q, DESC_MANIFEST, strlen(DESC_MANIFEST), z_encoding_application_json()); return; }
    if (!strncmp(rest, "@ui/", 4)) {
        for (const desc_file_t *f = DESC_FILES; f->path; f++)
            if (!strcmp(f->path, rest + 4)) { reply(q, f->data, f->len, z_encoding_application_octet_stream()); return; }
        reply_missing(q, rest + 4);
        return;
    }
    reply_missing(q, local);
}

int describe_serve(void)
{
    static const char *const what[] = { "@info", "@manifest", "@ui/**" };
    for (size_t i = 0; i < sizeof what / sizeof *what; i++) {
        char k[96], nk[160];
        snprintf(k, sizeof k, "%s/%s", DESC_ID, what[i]);
        ns_key(nk, sizeof nk, k);
        z_view_keyexpr_t ke;
        if (z_view_keyexpr_from_str(&ke, nk) < 0) return -1;
        z_owned_closure_query_t cb;
        z_closure_query(&cb, on_query, NULL, NULL);
        if (z_declare_queryable(z_loan(H.session), &g_q[g_nq], z_loan(ke), z_move(cb), NULL) < 0) {
            LOG("cannot serve %s", nk);
            return -1;
        }
        g_nq++;
    }
    return 0;
}

char *ext_file(const char *rel, size_t *len)
{
    if (H.ext_dir[0]) {
        char path[2048];
        snprintf(path, sizeof path, "%s/%s", H.ext_dir, rel);
        FILE *f = fopen(path, "rb");
        if (!f) return NULL;
        char *buf = NULL;
        if (!fseek(f, 0, SEEK_END)) {
            long n = ftell(f);
            if (n >= 0 && !fseek(f, 0, SEEK_SET) && (buf = malloc((size_t)n + 1))) {
                if (fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); buf = NULL; }
                else { buf[n] = 0; if (len) *len = (size_t)n; }
            }
        }
        fclose(f);
        return buf;
    }
    for (const desc_file_t *f = DESC_FILES; f->path; f++) {
        if (strcmp(f->path, rel)) continue;
        char *buf = malloc(f->len + 1);
        if (!buf) return NULL;
        memcpy(buf, f->data, f->len);
        buf[f->len] = 0;
        if (len) *len = f->len;
        return buf;
    }
    return NULL;
}

void describe_ready(void)
{
    char k[96], nk[160];
    snprintf(k, sizeof k, "node/%s/%s", DESC_ID, H.svc_id);
    ns_key(nk, sizeof nk, k);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) == 0 && z_liveliness_declare_token(z_loan(H.session), &g_node, z_loan(ke), NULL) == 0) g_have_node = 1;
    else LOG("cannot declare %s", nk);
}

void describe_stop(void)
{
    if (g_have_node) z_liveliness_undeclare_token(z_move(g_node));
    g_have_node = 0;
    for (int i = 0; i < g_nq; i++) z_undeclare_queryable(z_move(g_q[i]));
    g_nq = 0;
}
