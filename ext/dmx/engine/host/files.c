/* files.c — the show's files over the bus: `@files/<agent>`, which every agent serves (core/src/files.rs, docs/
 * MESH.md "Files"). dmx-host reads a file from the agent with the newest copy, lists a folder across the agents,
 * and writes to its own agent (STUDIO_NAME), or to every agent when it runs as a service with none. Nothing is read
 * from or written to this machine's disk, so the engine runs on any machine of the show. */
#include "host.h"

#define FILES_TIMEOUT_MS 3000
#define RANGE_TIMEOUT_MS 30000
#define RANGE_MAX (1024u * 1024u) /* well under zenoh-pico's 16 MiB reassembly limit */
#define READ_MAX (512u * 1024u * 1024u)

/* One reply: the answering agent (from its key), whether it is an error, and the bytes. */
typedef void (*reply_fn)(const char *agent, int ok, const uint8_t *data, size_t len, void *ctx);

/* A query on `@files/<agent>` (`*`: every agent); payload and attachment are optional. Calls `fn` for each reply.
   Returns the number of replies, or -1 when the query could not be sent. */
static int files_query(const char *agent, const void *payload, size_t plen, const char *attachment, int timeout_ms,
                       reply_fn fn, void *ctx)
{
    char rel[160], key[256];
    snprintf(rel, sizeof rel, "@files/%s", agent);
    ns_key(key, sizeof key, rel);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, key) < 0) return -1;
    z_get_options_t opts;
    z_get_options_default(&opts);
    z_owned_bytes_t pl, at;
    if (payload) {
        z_bytes_copy_from_buf(&pl, payload, plen);
        opts.payload = z_move(pl);
    }
    if (attachment) {
        z_bytes_copy_from_str(&at, attachment);
        opts.attachment = z_move(at);
    }
    opts.timeout_ms = (uint64_t)timeout_ms;
    opts.target = Z_QUERY_TARGET_ALL;
    opts.consolidation = z_query_consolidation_none();
    z_owned_closure_reply_t closure;
    z_owned_fifo_handler_reply_t handler;
    z_fifo_channel_reply_new(&closure, &handler, 16);
    if (z_get(z_loan(H.session), z_loan(ke), "", z_move(closure), &opts) < 0) {
        z_drop(z_move(handler));
        return -1;
    }
    int n = 0;
    z_owned_reply_t reply;
    while (z_recv(z_loan(handler), &reply) == Z_OK) {
        int ok = z_reply_is_ok(z_loan(reply));
        const z_loaned_bytes_t *bytes;
        char from[128] = "";
        if (ok) {
            const z_loaned_sample_t *s = z_reply_ok(z_loan(reply));
            bytes = z_sample_payload(s);
            z_view_string_t v;
            z_keyexpr_as_view_string(z_sample_keyexpr(s), &v);
            const char *k = z_string_data(z_loan(v));
            size_t kl = z_string_len(z_loan(v));
            const char *at_ = NULL;
            for (size_t i = 0; i + 7 <= kl; i++)
                if (!memcmp(k + i, "@files/", 7)) { at_ = k + i + 7; break; }
            if (at_) snprintf(from, sizeof from, "%.*s", (int)(k + kl - at_), at_);
        } else {
            bytes = z_reply_err_payload(z_reply_err(z_loan(reply)));
        }
        z_owned_slice_t sl;
        if (z_bytes_to_slice(bytes, &sl) == Z_OK) {
            fn(from, ok, z_slice_data(z_loan(sl)), z_slice_len(z_loan(sl)), ctx);
            z_drop(z_move(sl));
        }
        n++;
        z_drop(z_move(reply));
    }
    z_drop(z_move(handler));
    return n;
}

/* `s` as the inside of a JSON string. */
static void jesc(char *out, size_t cap, const char *s)
{
    size_t o = 0;
    for (; *s && o + 7 < cap; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') { out[o++] = '\\'; out[o++] = (char)c; }
        else if (c < 0x20) o += (size_t)snprintf(out + o, cap - o, "\\u%04x", c);
        else out[o++] = (char)c;
    }
    out[o] = 0;
}

/* The message of an error reply `{ message, code }`. */
static void error_text(const uint8_t *data, size_t len, char *err, size_t errcap)
{
    yyjson_doc *d = yyjson_read((const char *)data, len, 0);
    snprintf(err, errcap, "%s", jstr(d ? yyjson_doc_get_root(d) : NULL, "message", "error"));
    if (d) yyjson_doc_free(d);
}

/* ── read ───────────────────────────────────────────────────────────── */
typedef struct {
    char agent[128];
    double mtime;
    uint64_t size;
    int found;
} newest_t;

static void on_meta(const char *agent, int ok, const uint8_t *data, size_t len, void *ctx)
{
    newest_t *n = ctx;
    if (!ok || !agent[0]) return;
    yyjson_doc *d = yyjson_read((const char *)data, len, 0);
    yyjson_val *r = d ? yyjson_doc_get_root(d) : NULL;
    if (yyjson_is_obj(r) && yyjson_is_num(yyjson_obj_get(r, "size"))) {
        double mtime = jnum(r, "mtime", 0);
        if (!n->found || mtime > n->mtime) {
            snprintf(n->agent, sizeof n->agent, "%s", agent);
            n->mtime = mtime;
            n->size = (uint64_t)jint(r, "size", 0);
            n->found = 1;
        }
    }
    if (d) yyjson_doc_free(d);
}

typedef struct {
    char *buf;
    size_t at, want;
    int got;
    char err[200];
} range_t;

static void on_range(const char *agent, int ok, const uint8_t *data, size_t len, void *ctx)
{
    (void)agent;
    range_t *r = ctx;
    if (r->got) return;
    r->got = 1;
    if (!ok) return error_text(data, len, r->err, sizeof r->err);
    if (len > r->want) len = r->want;
    memcpy(r->buf + r->at, data, len);
    r->at += len;
}

char *files_read(const char *path, size_t *len, char *err, size_t errcap)
{
    char req[1200], p[1000];
    jesc(p, sizeof p, path);
    snprintf(req, sizeof req, "{\"path\":\"%s\"}", p);
    newest_t n = { 0 };
    if (files_query("*", req, strlen(req), NULL, FILES_TIMEOUT_MS, on_meta, &n) < 0 || !n.found) {
        snprintf(err, errcap, "no agent has %s", path);
        return NULL;
    }
    if (n.size > READ_MAX) { snprintf(err, errcap, "%s is too large", path); return NULL; }
    range_t r = { .buf = malloc(n.size + 1) };
    if (!r.buf) { snprintf(err, errcap, "out of memory"); return NULL; }
    while (r.at < n.size) {
        size_t want = n.size - r.at < RANGE_MAX ? n.size - r.at : RANGE_MAX;
        snprintf(req, sizeof req, "{\"path\":\"%s\",\"offset\":%zu,\"length\":%zu}", p, r.at, want);
        size_t before = r.at;
        r.got = 0;
        r.want = want;
        r.err[0] = 0;
        files_query(n.agent, req, strlen(req), NULL, RANGE_TIMEOUT_MS, on_range, &r);
        if (r.at == before) {
            snprintf(err, errcap, "%s from %s: %s", path, n.agent, r.err[0] ? r.err : "no answer");
            free(r.buf);
            return NULL;
        }
    }
    r.buf[n.size] = 0;
    if (len) *len = n.size;
    return r.buf;
}

/* ── list ───────────────────────────────────────────────────────────── */
typedef struct {
    files_entry_t *items;
    int n, cap;
} list_t;

static void on_list(const char *agent, int ok, const uint8_t *data, size_t len, void *ctx)
{
    (void)agent;
    list_t *l = ctx;
    if (!ok) return;
    yyjson_doc *d = yyjson_read((const char *)data, len, 0);
    yyjson_val *arr = d ? yyjson_doc_get_root(d) : NULL, *e;
    size_t i, max;
    if (yyjson_is_arr(arr)) yyjson_arr_foreach(arr, i, max, e) {
        if (strcmp(jstr(e, "type", ""), "file")) continue;
        const char *name = jstr(e, "name", "");
        double mtime = jnum(e, "mtime", 0);
        int j = 0;
        while (j < l->n && strcmp(l->items[j].name, name)) j++;
        if (j == l->n) {
            if (l->n == l->cap) {
                l->cap = l->cap ? l->cap * 2 : 16;
                l->items = realloc(l->items, (size_t)l->cap * sizeof *l->items);
            }
            l->n++;
            snprintf(l->items[j].name, sizeof l->items[j].name, "%s", name);
            l->items[j].mtime = -1;
        }
        if (mtime > l->items[j].mtime) {
            l->items[j].mtime = mtime;
            l->items[j].size = jint(e, "size", 0);
        }
    }
    if (d) yyjson_doc_free(d);
}

int files_list(const char *dir, files_entry_t **out)
{
    char req[1200], p[1000];
    jesc(p, sizeof p, dir);
    snprintf(req, sizeof req, "{\"path\":\"%s\",\"list\":true}", p);
    list_t l = { 0 };
    files_query("*", req, strlen(req), NULL, FILES_TIMEOUT_MS, on_list, &l);
    *out = l.items;
    return l.n;
}

/* ── write ──────────────────────────────────────────────────────────── */
typedef struct {
    int done, failed;
    char err[200];
} put_t;

static void on_put(const char *agent, int ok, const uint8_t *data, size_t len, void *ctx)
{
    (void)agent;
    put_t *p = ctx;
    if (ok) p->done++;
    else if (!p->failed++) error_text(data, len, p->err, sizeof p->err);
}

int files_write(const char *path, const void *data, size_t len, char *err, size_t errcap)
{
    const char *agent = getenv("STUDIO_NAME");
    char att[1200], ep[1000];
    jesc(ep, sizeof ep, path);
    snprintf(att, sizeof att, "{\"op\":\"put\",\"path\":\"%s\"}", ep);
    put_t p = { 0 };
    if (files_query(agent && *agent ? agent : "*", data, len, att, RANGE_TIMEOUT_MS, on_put, &p) < 0 || (!p.done && !p.failed)) {
        snprintf(err, errcap, "no agent took %s", path);
        return -1;
    }
    if (!p.done) { snprintf(err, errcap, "%s", p.err); return -1; }
    return 0;
}
