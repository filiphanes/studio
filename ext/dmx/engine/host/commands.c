/* commands.c — set/dmx/<key>, set/held/dmx/<key>, dmx/@program and dmx/@command/<id> (see host.h). Show
 * files and GDTF import are the dmx-files extension's, not the engine's.
 *
 * A set request (docs/MESH.md "Rule 1") carries the value as its payload
 * (none: null), `delete`, `merge`, `create` or `lead` as selector
 * parameters; the reply is { ok, value, revision } with the value as
 * applied, or the refusal { message, code }.
 *
 * dmx/@program sets and releases many programmer values in one request (a
 * preset recalled, a color on every cell of the rig): { values: { "<fixture>/
 * <sub>/<channelType>": 0..1 or null } } → { count }, or one refusal and
 * nothing changed.
 *
 * Commands write parameters like any client: go/back/off write
 * dmx/cuelist/<id>/current, blackout writes dmx/blackout, release deletes
 * the programmer keys. A reply is null (no command declares an output);
 * a failure is { message, code } with a code of public/codes.js. A command
 * takes one parameter, startAt. */
#include "host.h"

#include <math.h>
#include <stdarg.h>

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

/* An error reply { message, code }, the code one of public/codes.js. */
static void reply_err(z_owned_query_t *q, const char *code, const char *message)
{
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_strcpy(d, o, "message", message);
    yyjson_mut_obj_add_str(d, o, "code", code);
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
    const char *code;      /* NULL = ok, else one of public/codes.js */
    char message[400];
    char *reply;           /* malloc'd JSON, or NULL for null */
    int check;             /* only asked whether it could run: change nothing */
} result_t;

static void fail(result_t *r, const char *code, const char *fmt, ...)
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
    if (r->check) return;
    char key[64], json[32], err[400];
    snprintf(key, sizeof key, "dmx/cuelist/%u/current", cl);
    if (cue == floor(cue)) snprintf(json, sizeof json, "%lld", (long long)cue);
    else snprintf(json, sizeof json, "%.6g", cue);
    if (rec_write(key, json, err, sizeof err) < 0) fail(r, "failed", "%s", err);
}

static void cmd_step(result_t *r, yyjson_val *arg, int dir)
{
    dmx_id_t cl = (dmx_id_t)jint(arg, "cuelist", 0);
    if (!cl) cl = default_cuelist();
    dmx_show_t *S = tree_show(H.tree);
    if (find_cuelist(S, cl) < 0) return fail(r, "not-found", "unknown cuelist %u", cl);
    static float ids[CAP_CUES_PER_CL];
    int n = rec_cue_ids(cl, ids);
    if (dir == 0) return write_current(r, cl, 0);
    if (!n) return fail(r, "invalid", "cuelist %u has no cues", cl);
    float cur = rec_current(cl);
    int idx = -1;
    for (int i = 0; i < n; i++) if (fabsf(ids[i] - cur) < 0.001f) idx = i;
    int to = dir > 0 ? (idx < 0 ? 0 : (idx + 1) % n) : (idx < 0 ? n - 1 : (idx - 1 + n) % n);
    write_current(r, cl, ids[to]);
}

static void cmd_release(result_t *r)
{
    if (r->check) return;
    rec_program_clear();
}

static void cmd_blackout(result_t *r, yyjson_val *arg)
{
    if (r->check) return;
    int on = yyjson_is_bool(arg) ? yyjson_get_bool(arg) : !tree_blackout(H.tree);
    char err[400];
    if (rec_write("dmx/blackout", on ? "true" : "false", err, sizeof err) < 0) fail(r, "failed", "%s", err);
}

/* ── set requests ───────────────────────────────────────────────────── */
/* The value of a selector parameter ("merge;lead=ab12"): NULL when absent,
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

/* The first parameter of `params` that `allowed` (NULL-terminated) does not
   name, copied to buf; NULL when there is none. */
static const char *unknown_param(const char *params, const char *const *allowed, char *buf, size_t cap)
{
    for (const char *p = params; p && *p;) {
        size_t n = strcspn(p, ";&"), nl = strcspn(p, "=;&");
        int ok = !nl;
        for (const char *const *a = allowed; !ok && *a; a++) ok = strlen(*a) == nl && !strncmp(p, *a, nl);
        if (!ok) {
            snprintf(buf, cap, "%.*s", (int)nl, p);
            return buf;
        }
        p += n;
        if (*p) p++;
    }
    return NULL;
}

static void program(result_t *r, const char *params, yyjson_val *arg)
{
    static const char *const none[] = { NULL };
    char bad[64];
    if (unknown_param(params, none, bad, sizeof bad)) return fail(r, "unsupported", "dmx/@program takes no parameter \"%s\"", bad);
    int count;
    const char *code = rec_program(arg ? yyjson_obj_get(arg, "values") : NULL, &count, r->message, sizeof r->message);
    if (code) { r->code = code; return; }
    char json[40];
    snprintf(json, sizeof json, "{\"count\":%d}", count);
    r->reply = strdup(json);
}

/* A set request (docs/MESH.md "Rule 1"): `delete`, `merge` (the payload is
   a merge patch of the current value), `create` (refused when the key holds
   a value), `check` (validated, not applied), `lead` (taken, not fenced:
   one lighting engine has no controllers to fence), `startAt` (cmd_when);
   any other parameter is refused. */
static const char *const SET_PARAMS[] = { "delete", "merge", "create", "check", "lead", "startAt", NULL };

static void set_request(result_t *r, const char *key, const char *params, const char *payload, size_t len)
{
    char buf[64];
    if (unknown_param(params, SET_PARAMS, buf, sizeof buf))
        return fail(r, "unsupported", "%s: no parameter \"%s\" (one of delete, merge, create, check, lead, startAt)", key, buf);
    int deleting = param(params, "delete", buf, sizeof buf) != NULL;
    int merge = param(params, "merge", buf, sizeof buf) != NULL;
    int create = param(params, "create", buf, sizeof buf) != NULL;
    int check = param(params, "check", buf, sizeof buf) != NULL;
    if (deleting && (merge || create)) return fail(r, "invalid", "%s: delete takes no merge or create", key);
    char *out = NULL;
    uint64_t rev = 0;
    const char *json = deleting ? NULL : (len ? payload : "null");
    const char *code = !strncmp(key, "held/", 5) ? holds_set(key, json, merge, check || create, &out, &rev, r->message, sizeof r->message)
                                                 : rec_set(key, json, merge, create, check, &out, &rev, r->message, sizeof r->message);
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
#define MAX_SCHEDULE_MS 60000.0

int cmd_when(const char *key, const char *params, z_owned_query_t *q, double *at_ms)
{
    *at_ms = 0;
    int set = !strncmp(key, "set/", 4);
    if ((!set && strncmp(key, "dmx/@command/", 13)) || !params) return 0;
    static const char *const allowed[] = { "startAt", "check", NULL };
    char bad[64];
    if (!set && unknown_param(params, allowed, bad, sizeof bad)) { /* a set's are checked in set_request */
        char msg[160];
        snprintf(msg, sizeof msg, "%s: no parameter \"%s\" (a command takes startAt and check)", key, bad);
        reply_err(q, "unsupported", msg);
        return -1;
    }
    for (const char *p = params; p && *p;) {
        size_t n = strcspn(p, ";&");
        if (n > 8 && !strncmp(p, "startAt=", 8)) {
            char num[48];
            size_t vn = n - 8 < sizeof num - 1 ? n - 8 : sizeof num - 1;
            memcpy(num, p + 8, vn);
            num[vn] = 0;
            char *end;
            double at = strtod(num, &end);
            char msg[160];
            if (end == num || *end || !isfinite(at)) {
                snprintf(msg, sizeof msg, "startAt \"%s\" is not a hub time in ms", num);
                reply_err(q, "invalid", msg);
                return -1;
            }
            double ahead = at - hub_now_ms();
            if (ahead > MAX_SCHEDULE_MS) {
                snprintf(msg, sizeof msg, "%s: startAt is %.0f s ahead (at most %.0f s)", key, ahead / 1000, MAX_SCHEDULE_MS / 1000);
                reply_err(q, "invalid", msg);
                return -1;
            }
            if (ahead <= 0) return 0;
            *at_ms = at;
            return 1;
        }
        p += n;
        if (*p) p++;
    }
    return 0;
}

void cmd_handle(const char *key, const char *params, const char *payload, size_t len, z_owned_query_t *q)
{
    char buf[8];
    result_t r = { NULL, "", NULL, param(params, "check", buf, sizeof buf) != NULL };
    if (!strncmp(key, "svc/", 4) && strstr(key, "/@endpoints")) {
        /* asked with wildcards for every service: the reply names this service's own key */
        char list[4096], at[96];
        snprintf(at, sizeof at, "svc/dmx/%s/@endpoints", H.svc_id);
        if (host_endpoints(list, sizeof list) < 0) reply_err(q, "failed", "endpoint list too long");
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
        fail(&r, "invalid", "%s: the argument is not JSON", key);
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
            if (!checked) { fail(&r, "invalid", "%s: invalid argument (%s)", key, why); goto done; }
            arg = yyjson_doc_get_root(checked);
        }
        if (yyjson_is_null(arg)) arg = NULL;
        if (!strcmp(id, "go")) cmd_step(&r, arg, 1);
        else if (!strcmp(id, "back")) cmd_step(&r, arg, -1);
        else if (!strcmp(id, "off")) cmd_step(&r, arg, 0);
        else if (!strcmp(id, "release")) cmd_release(&r);
        else if (!strcmp(id, "blackout")) cmd_blackout(&r, arg);
        else fail(&r, "not-found", "%s: no such command", key);
    } else if (!strcmp(key, "dmx/@program")) program(&r, params, arg);
    else fail(&r, "not-found", "%s: not served", key);
    if (checked) yyjson_doc_free(checked);
done:
    if (in) yyjson_doc_free(in);
    if (r.code) reply_err(q, r.code, r.message);
    else reply_json(q, r.reply ? r.reply : "null");
    free(r.reply);
}

