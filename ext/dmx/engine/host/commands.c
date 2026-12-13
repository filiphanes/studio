/* commands.c — set/dmx/<key>, dmx/@command/<id>, the dmx/@shows and
 * dmx/@import queries, show files (see host.h).
 *
 * A set request (docs/MESH.md "Rule 1") carries the value as its payload
 * (none: null), `delete` or `expect=<revision>` as selector parameters; the
 * reply is { ok, value, revision } with the value as applied, or the refusal
 * { message, code }.
 *
 * Commands write parameters like any client: go/back/off write
 * dmx/cuelist/<id>/current, blackout writes dmx/blackout, release deletes
 * the programmer keys. A reply is null (no command declares an output);
 * a failure is { message, code } with an HTTP-style code. */
#include "host.h"
#include "gdtf_import.h"
#include "gdtf_media.h"
#include "media.h"

#include <dirent.h>
#include <errno.h>
#include <math.h>
#include <stdarg.h>
#include <sys/stat.h>

/* ── replies ────────────────────────────────────────────────────────── */

/* A reply on `at` (a key of ours, namespaced here) or, when NULL, on the query's own key. */
static void reply_json_at(z_owned_query_t *q, const char *at, const char *json)
{
    z_owned_bytes_t payload;
    z_bytes_copy_from_str(&payload, json);
    z_owned_encoding_t enc;
    z_encoding_clone(&enc, z_encoding_application_json());
    z_query_reply_options_t opts;
    z_query_reply_options_default(&opts);
    opts.encoding = z_move(enc);
    char nk[256];
    z_view_keyexpr_t ke;
    if (at) {
        ns_key(nk, sizeof nk, at);
        if (z_view_keyexpr_from_str(&ke, nk) < 0) { LOG("reply key %s", nk); z_drop(z_move(payload)); return; }
    }
    if (z_query_reply(z_loan(*q), at ? z_loan(ke) : z_query_keyexpr(z_loan(*q)), z_move(payload), &opts) < 0)
        LOG("reply failed");
}

static void reply_json(z_owned_query_t *q, const char *json) { reply_json_at(q, NULL, json); }

static void reply_err(z_owned_query_t *q, int code, const char *message)
{
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_strcpy(d, o, "message", message);
    yyjson_mut_obj_add_int(d, o, "code", code);
    char *json = yyjson_mut_write(d, 0, NULL);
    z_owned_bytes_t payload;
    z_bytes_copy_from_str(&payload, json);
    z_owned_encoding_t enc;
    z_encoding_clone(&enc, z_encoding_application_json());
    z_query_reply_err_options_t opts;
    z_query_reply_err_options_default(&opts);
    opts.encoding = z_move(enc);
    if (z_query_reply_err(z_loan(*q), z_move(payload), &opts) < 0) LOG("error reply failed");
    free(json);
    yyjson_mut_doc_free(d);
}

/* A command's outcome: NULL reply JSON = "null". */
typedef struct {
    int code;              /* 0 = ok */
    char message[400];
    char *reply;           /* malloc'd JSON, or NULL for null */
} result_t;

static void fail(result_t *r, int code, const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(r->message, sizeof r->message, fmt, ap);
    va_end(ap);
    r->code = code;
}

/* ── playback ───────────────────────────────────────────────────────── */
/* The cuelist a command without { cuelist } acts on: the lowest active
   one, else the lowest one, else 1. */
static dmx_id_t default_cuelist(void)
{
    dmx_show_t *S = tree_show(H.tree);
    dmx_id_t best = 0, lowest = 0;
    for (int i = 0; i < S->n_cuelists; i++) {
        dmx_id_t id = S->cuelists[i].id;
        if (!lowest || id < lowest) lowest = id;
        if (rec_current(id) > 0 && (!best || id < best)) best = id;
    }
    return best ? best : lowest ? lowest : 1;
}

static void write_current(result_t *r, dmx_id_t cl, double cue)
{
    char key[64], json[32], err[400];
    snprintf(key, sizeof key, "dmx/cuelist/%u/current", cl);
    if (cue == floor(cue)) snprintf(json, sizeof json, "%lld", (long long)cue);
    else snprintf(json, sizeof json, "%.6g", cue);
    if (rec_write(key, json, err, sizeof err) < 0) fail(r, 500, "%s", err);
}

static void cmd_step(result_t *r, yyjson_val *arg, int dir)
{
    dmx_id_t cl = (dmx_id_t)jint(arg, "cuelist", 0);
    if (!cl) cl = default_cuelist();
    dmx_show_t *S = tree_show(H.tree);
    if (find_cuelist(S, cl) < 0) return fail(r, 404, "unknown cuelist %u", cl);
    static float ids[CAP_CUES_PER_CL];
    int n = rec_cue_ids(cl, ids);
    if (dir == 0) return write_current(r, cl, 0);
    if (!n) return fail(r, 409, "cuelist %u has no cues", cl);
    float cur = rec_current(cl);
    int idx = -1;
    for (int i = 0; i < n; i++) if (fabsf(ids[i] - cur) < 0.001f) idx = i;
    int to = dir > 0 ? (idx < 0 ? 0 : (idx + 1) % n) : (idx < 0 ? n - 1 : (idx - 1 + n) % n);
    write_current(r, cl, ids[to]);
}

static void cmd_release(result_t *r)
{
    char **keys;
    int n = kv_keys("dmx/programmer/", &keys);
    for (int i = 0; i < n; i++) rec_remove(keys[i]);
    kv_free_keys(keys, n);
    char err[200];
    if (tree_delete(H.tree, "/programmer", err, sizeof err) < 0) fail(r, 500, "%s", err);
}

static void cmd_blackout(result_t *r, yyjson_val *arg)
{
    int on = yyjson_is_bool(arg) ? yyjson_get_bool(arg) : !tree_blackout(H.tree);
    char err[400];
    if (rec_write("dmx/blackout", on ? "true" : "false", err, sizeof err) < 0) fail(r, 500, "%s", err);
}

/* ── show files ─────────────────────────────────────────────────────── */
static void save_one(entry_t *e, void *arg)
{
    yyjson_mut_doc *d = ((void **)arg)[0];
    yyjson_mut_val *recs = ((void **)arg)[1];
    if (e->output || !e->raw) return;
    prop_t p = schema_prop(e->key);
    if (!p.schema || p.read_only || !p.persist) return;
    yyjson_doc *v = yyjson_read(e->raw, strlen(e->raw), 0);
    if (!v) return;
    yyjson_mut_obj_add(recs, yyjson_mut_strcpy(d, e->key + 4), yyjson_val_mut_copy(d, yyjson_doc_get_root(v)));
    yyjson_doc_free(v);
}

static int cmp_key(const void *a, const void *b)
{
    int ra = rec_rank(*(const char *const *)a), rb = rec_rank(*(const char *const *)b);
    return ra != rb ? ra - rb : strcmp(*(const char *const *)a, *(const char *const *)b);
}

static void cmd_save(result_t *r, yyjson_val *arg)
{
    const char *name = jstr(arg, "name", "");
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_int(d, o, "format", 1);
    yyjson_mut_val *recs = yyjson_mut_obj(d);
    yyjson_mut_obj_add_val(d, o, "records", recs);
    /* in dependency order, so the file reads like the show */
    char **keys;
    int n = kv_keys("dmx/", &keys);
    qsort(keys, (size_t)n, sizeof *keys, cmp_key);
    void *arg2[2] = { d, recs };
    for (int i = 0; i < n; i++) {
        entry_t *e = kv_find(keys[i]);
        if (e) save_one(e, arg2);
    }
    kv_free_keys(keys, n);
    size_t len = 0;
    char *json = yyjson_mut_write(d, YYJSON_WRITE_PRETTY_TWO_SPACES, &len);
    char path[256], err[300];
    snprintf(path, sizeof path, "/files/dmx/shows/%s.show.json", name);
    int st = http_put(path, "application/json", json, len, err, sizeof err);
    if (st < 200 || st >= 300) fail(r, st > 0 ? st : 502, "cannot save the show \"%s\": %s", name, err);
    free(json);
    yyjson_mut_doc_free(d);
}

static char *read_file(const char *path, size_t *len)
{
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (n < 0 || n > 512L * 1024 * 1024) { fclose(f); return NULL; }
    char *buf = malloc((size_t)n + 1);
    if (buf && fread(buf, 1, (size_t)n, f) != (size_t)n) { free(buf); buf = NULL; }
    fclose(f);
    if (buf) { buf[n] = 0; if (len) *len = (size_t)n; }
    return buf;
}

static void cmd_load(result_t *r, yyjson_val *arg)
{
    const char *name = jstr(arg, "name", "");
    char path[2048];
    if (!strcmp(name, "demo")) snprintf(path, sizeof path, "%s/demo.show.json", H.ext_dir);
    else snprintf(path, sizeof path, "%s/dmx/shows/%s.show.json", H.files_dir, name);
    size_t len = 0;
    char *buf = read_file(path, &len);
    if (!buf) return fail(r, 404, "no show \"%s\"", name);
    yyjson_doc *doc = yyjson_read(buf, len, 0);
    free(buf);
    yyjson_val *root = doc ? yyjson_doc_get_root(doc) : NULL;
    yyjson_val *recs = yyjson_obj_get(root, "records");
    if (!root || jint(root, "format", 0) != 1 || !yyjson_is_obj(recs)) {
        if (doc) yyjson_doc_free(doc);
        return fail(r, 422, "\"%s\" is not a show file (format 1)", name);
    }
    /* the file's keys, in dependency order */
    size_t n = yyjson_obj_size(recs), i, max;
    char **fk = calloc(n + 1, sizeof *fk);
    yyjson_val *k, *v;
    size_t nf = 0;
    yyjson_obj_foreach(recs, i, max, k, v) {
        char key[256];
        snprintf(key, sizeof key, "dmx/%s", yyjson_get_str(k));
        prop_t p = schema_prop(key);
        if (!p.schema || p.read_only) { LOG("load %s: skipped %s", name, key); continue; }
        fk[nf++] = strdup(key);
    }
    qsort(fk, nf, sizeof *fk, cmp_key);

    /* everything of the current show the file does not have goes */
    char **old;
    int no = kv_keys("dmx/", &old);
    for (int j = 0; j < no; j++) {
        if (!strcmp(old[j], "dmx/status") || !strcmp(old[j], "dmx/timecode/live")) continue;
        int keep = 0;
        for (size_t f = 0; f < nf && !keep; f++) keep = !strcmp(fk[f], old[j]);
        if (!keep) kv_delete_own(old[j]);
    }
    kv_free_keys(old, no);
    rec_reset();

    int failed = 0;
    char first[400] = "";
    for (size_t f = 0; f < nf; f++) {
        yyjson_val *val = yyjson_obj_get(recs, fk[f] + 4);
        char *json = yyjson_val_write(val, 0, NULL);
        char err[400];
        if (json && rec_import(fk[f], json, err, sizeof err) < 0) {
            if (!failed++) snprintf(first, sizeof first, "%s", err);
            ERR_EVENT("invalid", fk[f], "load %s: %s", name, err);
            /* the key stays out of the show: remove a stale copy */
            kv_delete_own(fk[f]);
        }
        free(json);
        free(fk[f]);
    }
    free(fk);
    yyjson_doc_free(doc);
    tree_compile(H.tree);
    if (failed) fail(r, 422, "show \"%s\" loaded with %d refused record(s), first: %s", name, failed, first);
}

static void q_shows(result_t *r)
{
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_val *arr = yyjson_mut_arr(d);
    yyjson_mut_obj_add_val(d, o, "shows", arr);
    char dir[2048];
    snprintf(dir, sizeof dir, "%s/dmx/shows", H.files_dir);
    DIR *dp = opendir(dir);
    struct dirent *de;
    while (dp && (de = readdir(dp))) {
        size_t l = strlen(de->d_name);
        const char *sfx = ".show.json";
        if (de->d_name[0] == '.' || l <= strlen(sfx) || strcmp(de->d_name + l - strlen(sfx), sfx)) continue;
        char p[4096];
        snprintf(p, sizeof p, "%s/%s", dir, de->d_name);
        struct stat st;
        if (stat(p, &st) || !S_ISREG(st.st_mode)) continue;
        yyjson_mut_val *s = yyjson_mut_arr_add_obj(d, arr);
        yyjson_mut_obj_add_strncpy(d, s, "name", de->d_name, l - strlen(sfx));
        char file[600];
        snprintf(file, sizeof file, "shows/%s", de->d_name);
        yyjson_mut_obj_add_strcpy(d, s, "file", file);
        yyjson_mut_obj_add_int(d, s, "size", (int64_t)st.st_size);
#ifdef __APPLE__
        double mod = (double)st.st_mtimespec.tv_sec * 1000.0 + floor(st.st_mtimespec.tv_nsec / 1e6);
#else
        double mod = (double)st.st_mtim.tv_sec * 1000.0 + floor(st.st_mtim.tv_nsec / 1e6);
#endif
        yyjson_mut_obj_add_real(d, s, "modified", mod);
    }
    if (dp) closedir(dp);
    char demo[2048];
    snprintf(demo, sizeof demo, "%s/demo.show.json", H.ext_dir);
    struct stat st;
    if (!stat(demo, &st)) {
        yyjson_mut_val *s = yyjson_mut_arr_add_obj(d, arr);
        yyjson_mut_obj_add_str(d, s, "name", "demo");
        yyjson_mut_obj_add_null(d, s, "file");
        yyjson_mut_obj_add_int(d, s, "size", (int64_t)st.st_size);
        yyjson_mut_obj_add_null(d, s, "modified");
        yyjson_mut_obj_add_bool(d, s, "bundled", true);
    }
    r->reply = yyjson_mut_write(d, 0, NULL);
    yyjson_mut_doc_free(d);
}

/* ── GDTF import ────────────────────────────────────────────────────── */
static int media_upload(void *opaque, const char *name, const char *data, size_t len)
{
    (void)opaque;
    const char *ext = strrchr(name, '.');
    const char *ct = !ext ? "application/octet-stream"
                   : !strcasecmp(ext, ".png") ? "image/png"
                   : !strcasecmp(ext, ".svg") ? "image/svg+xml"
                   : (!strcasecmp(ext, ".jpg") || !strcasecmp(ext, ".jpeg")) ? "image/jpeg"
                   : !strcasecmp(ext, ".gif") ? "image/gif"
                   : !strcasecmp(ext, ".webp") ? "image/webp" : "application/octet-stream";
    char path[512], err[300];
    snprintf(path, sizeof path, "/files/dmx/media/%s", name);
    int st = http_put(path, ct, data, len, err, sizeof err);
    if (st < 200 || st >= 300) { LOG("media %s: %s", name, err); return -1; }
    return 0;
}

static int id_in(const dmx_id_t *ids, int n, dmx_id_t id)
{
    for (int i = 0; i < n; i++) if (ids[i] == id) return 1;
    return 0;
}

static void q_import(result_t *r, yyjson_val *arg)
{
    const char *file = jstr(arg, "file", NULL);
    if (!file || !*file) return fail(r, 400, "dmx/@import: { file } is required");
    const char *base = file;
    if (!strncmp(base, "/files/dmx/", 11)) base += 11;
    if (!strncmp(base, "gdtf/", 5)) base += 5;
    if (strstr(base, "..") || strchr(base, '/') || strchr(base, '\\'))
        return fail(r, 400, "dmx/@import: \"%s\" is not a file in files/dmx/gdtf/", file);
    char path[2048];
    snprintf(path, sizeof path, "%s/dmx/gdtf/%s", H.files_dir, base);
    size_t len = 0;
    char *zip = read_file(path, &len);
    if (!zip) return fail(r, 404, "dmx/@import: no file gdtf/%s", base);

    dmx_show_t *S = tree_show(H.tree);
    static dmx_id_t fam0[CAP_FAMILIES], ct0[CAP_CHTYPES], ft0[CAP_FT];
    int nfam = S->n_families, nct = S->n_chtypes, nft = S->n_ftypes;
    for (int i = 0; i < nfam; i++) fam0[i] = S->families[i].id;
    for (int i = 0; i < nct; i++) ct0[i] = S->chtypes[i].id;
    for (int i = 0; i < nft; i++) ft0[i] = S->ftypes[i].id;

    static gdtf_import_result_t res;
    memset(&res, 0, sizeof res);
    char err[300];
    if (gdtf_import(S, (const unsigned char *)zip, len, NULL, &res, err, sizeof err) != 0) {
        free(zip);
        return fail(r, 422, "dmx/@import %s: %s", base, err);
    }
    for (int w = 0; w < res.n_warnings; w++) LOG("import %s: %s", base, res.warnings[w]);
    tree_mark_structural(H.tree);

    /* artwork → files/dmx/media/, attached to the new fixture types */
    char prefix[96] = "", raw[200];
    snprintf(raw, sizeof raw, "%s-%s", res.manufacturer, res.fixture);
    media_sanitize_prefix(raw, prefix, sizeof prefix);
    static gdtf_media_result_t med;
    memset(&med, 0, sizeof med);
    media_set_writer(media_upload, NULL, "/files/dmx/media/");
    char merr[GDTF_ERR_CAP];
    int mok = gdtf_extract_media((const unsigned char *)zip, len, prefix[0] ? prefix : "gdtf", &med, merr, sizeof merr) == 0;
    media_set_writer(NULL, NULL, NULL);
    free(zip);
    if (!mok) LOG("import %s: no artwork (%s)", base, merr);
    for (int t = 0; t < res.n_types && mok; t++) {
        dmx_id_t ft = res.types[t].ft_id;
        if (med.thumbnail[0]) tree_ft_set_image(H.tree, ft, med.thumbnail, err, sizeof err);
        int fi = find_ft(S, ft);
        if (fi < 0) continue;
        for (int w = 0; w < med.n_wheels; w++)
            for (int s = 0; s < med.wheels[w].n_slots; s++) {
                gdtf_slot_t *sl = &med.wheels[w].slots[s];
                if (!sl->url[0]) continue;
                ft_t *f = &S->ftypes[fi];
                int found = 0;
                for (int g = 0; g < f->n_gobos && !found; g++)
                    if (!strcmp(f->gobos[g].name, sl->name)) {
                        snprintf(f->gobos[g].image, sizeof f->gobos[g].image, "%s", sl->url);
                        found = 1;
                    }
                if (!found) tree_ft_add_gobo(H.tree, ft, sl->name, sl->url, err, sizeof err);
            }
    }

    /* records for what the import created */
    for (int i = 0; i < S->n_families; i++)
        if (!id_in(fam0, nfam, S->families[i].id)) rec_publish_object("family", S->families[i].id);
    for (int i = 0; i < S->n_chtypes; i++)
        if (!id_in(ct0, nct, S->chtypes[i].id)) rec_publish_object("channel-type", S->chtypes[i].id);
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_val *arr = yyjson_mut_arr(d);
    yyjson_mut_obj_add_val(d, o, "fixtureTypes", arr);
    for (int i = 0; i < S->n_ftypes; i++)
        if (!id_in(ft0, nft, S->ftypes[i].id)) {
            rec_publish_object("fixture-type", S->ftypes[i].id);
            yyjson_mut_arr_add_uint(d, arr, S->ftypes[i].id);
        }
    r->reply = yyjson_mut_write(d, 0, NULL);
    yyjson_mut_doc_free(d);
}

/* ── set requests ───────────────────────────────────────────────────── */
/* The value of a selector parameter ("delete;expect=123"): NULL when absent,
   "" for a bare name. */
static const char *param(const char *params, const char *name, char *buf, size_t cap)
{
    size_t nl = strlen(name);
    for (const char *p = params; p && *p;) {
        const char *end = p + strcspn(p, ";&");
        if ((size_t)(end - p) >= nl && !strncmp(p, name, nl) && (p + nl == end || p[nl] == '=')) {
            const char *v = p + nl == end ? end : p + nl + 1;
            snprintf(buf, cap, "%.*s", (int)(end - v), v);
            return buf;
        }
        p = *end ? end + 1 : end;
    }
    return NULL;
}

static void set_request(result_t *r, const char *key, const char *params, const char *payload, size_t len)
{
    char del[8], expect[32];
    int deleting = param(params, "delete", del, sizeof del) != NULL;
    const char *exp = param(params, "expect", expect, sizeof expect);
    char *out = NULL;
    uint64_t rev = 0;
    int code = rec_set(key, deleting ? NULL : (len ? payload : "null"), exp, &out, &rev, r->message, sizeof r->message);
    if (code) {
        r->code = code;
        free(out);
        return;
    }
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_bool(d, o, "ok", true);
    yyjson_doc *v = yyjson_read(out ? out : "null", out ? strlen(out) : 4, 0);
    if (v) yyjson_mut_obj_add_val(d, o, "value", yyjson_val_mut_copy(d, yyjson_doc_get_root(v)));
    else yyjson_mut_obj_add_null(d, o, "value");
    char revs[24];
    snprintf(revs, sizeof revs, "%llu", (unsigned long long)rev);
    if (rev) yyjson_mut_obj_add_strcpy(d, o, "revision", revs);
    else yyjson_mut_obj_add_null(d, o, "revision");
    r->reply = yyjson_mut_write(d, 0, NULL);
    if (v) yyjson_doc_free(v);
    yyjson_mut_doc_free(d);
    free(out);
}

/* ── dispatch ───────────────────────────────────────────────────────── */
void cmd_handle(const char *key, const char *params, const char *payload, size_t len, z_owned_query_t *q)
{
    result_t r = { 0, "", NULL };
    if (!strncmp(key, "svc/", 4) && strstr(key, "/@endpoints")) {
        /* asked with wildcards for every service: the reply names this service's own key */
        char list[4096], at[96];
        snprintf(at, sizeof at, "svc/dmx/%s/@endpoints", H.svc_id);
        if (host_endpoints(list, sizeof list) < 0) reply_err(q, 500, "endpoint list too long");
        else reply_json_at(q, at, list);
        return;
    }
    if (!strncmp(key, "set/", 4)) {
        set_request(&r, key + 4, params, payload, len);
        if (r.code) reply_err(q, r.code, r.message);
        else reply_json(q, r.reply ? r.reply : "null");
        free(r.reply);
        return;
    }
    yyjson_doc *in = len ? yyjson_read(payload, len, 0) : NULL;
    if (len && !in) {
        fail(&r, 400, "%s: the argument is not JSON", key);
        goto done;
    }
    yyjson_val *arg = in ? yyjson_doc_get_root(in) : NULL;
    yyjson_doc *checked = NULL;
    if (!strncmp(key, "dmx/@command/", 13)) {
        const char *id = key + 13;
        yyjson_val *schema = schema_command_input(id);
        if (schema) {
            yyjson_doc *nul = NULL;
            if (!arg) { nul = yyjson_read("null", 4, 0); arg = yyjson_doc_get_root(nul); }
            char why[300];
            int coerced = 0;
            checked = schema_check(arg, schema, 1, &coerced, why, sizeof why);
            if (nul) yyjson_doc_free(nul);
            if (!checked) { fail(&r, 400, "%s: invalid argument (%s)", key, why); goto done; }
            arg = yyjson_doc_get_root(checked);
        }
        if (yyjson_is_null(arg)) arg = NULL;
        if (!strcmp(id, "go")) cmd_step(&r, arg, 1);
        else if (!strcmp(id, "back")) cmd_step(&r, arg, -1);
        else if (!strcmp(id, "off")) cmd_step(&r, arg, 0);
        else if (!strcmp(id, "release")) cmd_release(&r);
        else if (!strcmp(id, "blackout")) cmd_blackout(&r, arg);
        else if (!strcmp(id, "save")) cmd_save(&r, arg);
        else if (!strcmp(id, "load")) cmd_load(&r, arg);
        else fail(&r, 404, "%s: no such command", key);
    } else if (!strcmp(key, "dmx/@shows")) q_shows(&r);
    else if (!strcmp(key, "dmx/@import")) q_import(&r, arg);
    else fail(&r, 404, "%s: not served", key);
    if (checked) yyjson_doc_free(checked);
done:
    if (in) yyjson_doc_free(in);
    if (r.code) reply_err(q, r.code, r.message);
    else reply_json(q, r.reply ? r.reply : "null");
    free(r.reply);
}

