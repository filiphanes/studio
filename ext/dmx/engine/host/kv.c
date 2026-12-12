/* kv.c — the KV cache, own writes, the hub clock, restores, events and
 * requests (see host.h). Main thread only, except the hub clock and
 * hub_token, which the hub watcher thread (main.c) uses too. */
#include "host.h"

#include <math.h>
#include <stdarg.h>
#include <time.h>

/* ── cache ──────────────────────────────────────────────────────────── */
#define NBUCKETS 4096
static entry_t *g_buckets[NBUCKETS];

static uint32_t hash(const char *s)
{
    uint32_t h = 2166136261u;
    for (; *s; s++) { h ^= (uint8_t)*s; h *= 16777619u; }
    return h;
}

entry_t *kv_find(const char *key)
{
    for (entry_t *e = g_buckets[hash(key) % NBUCKETS]; e; e = e->next)
        if (!strcmp(e->key, key)) return e;
    return NULL;
}

entry_t *kv_set(const char *key, const char *raw, yyjson_doc *doc, uint64_t rev)
{
    entry_t *e = kv_find(key);
    if (!e) {
        e = calloc(1, sizeof *e);
        e->key = strdup(key);
        uint32_t b = hash(key) % NBUCKETS;
        e->next = g_buckets[b];
        g_buckets[b] = e;
    }
    free(e->raw);
    if (e->doc && e->doc != doc) yyjson_doc_free(e->doc);
    e->raw = strdup(raw ? raw : "null");
    e->doc = doc;
    e->rev = rev;
    return e;
}

void kv_forget(const char *key)
{
    uint32_t b = hash(key) % NBUCKETS;
    for (entry_t **pp = &g_buckets[b]; *pp; pp = &(*pp)->next) {
        if (strcmp((*pp)->key, key)) continue;
        entry_t *e = *pp;
        *pp = e->next;
        free(e->key);
        free(e->raw);
        if (e->doc) yyjson_doc_free(e->doc);
        free(e);
        return;
    }
}

static int cmp_str(const void *a, const void *b)
{
    return strcmp(*(char *const *)a, *(char *const *)b);
}

int kv_keys(const char *prefix, char ***out)
{
    size_t pl = strlen(prefix);
    int n = 0, cap = 64;
    char **keys = malloc(sizeof(char *) * (size_t)cap);
    for (int b = 0; b < NBUCKETS; b++)
        for (entry_t *e = g_buckets[b]; e; e = e->next) {
            if (strncmp(e->key, prefix, pl)) continue;
            if (n == cap) { cap *= 2; keys = realloc(keys, sizeof(char *) * (size_t)cap); }
            keys[n++] = strdup(e->key);
        }
    qsort(keys, (size_t)n, sizeof(char *), cmp_str);
    *out = keys;
    return n;
}

void kv_free_keys(char **keys, int n)
{
    for (int i = 0; i < n; i++) free(keys[i]);
    free(keys);
}

void kv_each(const char *prefix, void (*fn)(entry_t *e, void *arg), void *arg)
{
    char **keys;
    int n = kv_keys(prefix, &keys);
    for (int i = 0; i < n; i++) {
        entry_t *e = kv_find(keys[i]);
        if (e) fn(e, arg);
    }
    kv_free_keys(keys, n);
}

/* ── clocks ─────────────────────────────────────────────────────────── */
int64_t mono_us(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static double wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static double g_offset_ms = 0;     /* hub clock − local wall clock */
static double g_best_rtt = -1;     /* round trip of the sample g_offset_ms came from */
static int64_t g_best_at = 0;

static pthread_mutex_t g_clock_mu = PTHREAD_MUTEX_INITIALIZER;

double hub_now_ms(void)
{
    pthread_mutex_lock(&g_clock_mu);
    double offset = g_offset_ms;
    pthread_mutex_unlock(&g_clock_mu);
    return wall_ms() + offset;
}

/* One NTP-style sample: the offset from the reply's midpoint. A burst keeps
   the lowest round trip; later samples replace an old one (> 60 s) or a
   worse one. */
void hub_clock_sample(int burst, int timeout_ms)
{
    for (int i = 0; i < (burst > 0 ? burst : 1); i++) {
        int64_t t0 = mono_us();
        double w0 = wall_ms();
        yyjson_doc *d = NULL;
        char err[160];
        char hk[160];
        ns_key(hk, sizeof hk, "hub/time");
        if (bus_request(hk, NULL, timeout_ms, &d, err, sizeof err, NULL) != 0) {
            LOG("hub/time: %s", err);
            return;
        }
        int64_t t1 = mono_us();
        yyjson_val *r = yyjson_doc_get_root(d);
        if (yyjson_is_num(r)) {
            double rtt = (double)(t1 - t0) / 1000.0;
            double hub = yyjson_get_num(r);
            double offset = hub - (w0 + rtt / 2.0);
            pthread_mutex_lock(&g_clock_mu);
            if (g_best_rtt < 0 || rtt <= g_best_rtt || t1 - g_best_at > 60 * 1000000LL) {
                g_offset_ms = offset;
                g_best_rtt = rtt;
                g_best_at = t1;
            }
            pthread_mutex_unlock(&g_clock_mu);
        }
        yyjson_doc_free(d);
    }
}

/* ── revisions: NTP64 timestamps on a hybrid logical clock ──────────── */
static uint64_t g_hlc;

void kv_note_rev(uint64_t rev) { if (rev > g_hlc) g_hlc = rev; }

static uint64_t ntp64_of_ms(double ms)
{
    double s = floor(ms / 1000.0);
    uint64_t frac = (uint64_t)(((ms - s * 1000.0) / 1000.0) * 4294967296.0);
    return ((uint64_t)s << 32) | (frac & 0xffffffffu);
}

static z_timestamp_t stamp(void)
{
    uint64_t t = ntp64_of_ms(hub_now_ms());
    if (t <= g_hlc) t = g_hlc + 1;
    g_hlc = t;
    z_timestamp_t ts;
    memset(&ts, 0, sizeof ts);
    ts.valid = true;
    ts.id = z_info_zid(z_loan(H.session));
    ts.time = t;
    return ts;
}

/* ── own echoes: revisions of this process's writes that come back ──── */
#define NECHO 256
static struct { char key[160]; uint64_t rev; } g_echo[NECHO];
static int g_echo_at;

static void echo_add(const char *key, uint64_t rev)
{
    snprintf(g_echo[g_echo_at].key, sizeof g_echo[g_echo_at].key, "%s", key);
    g_echo[g_echo_at].rev = rev;
    g_echo_at = (g_echo_at + 1) % NECHO;
}

int kv_take_echo(const char *key, uint64_t rev)
{
    for (int i = 0; i < NECHO; i++)
        if (g_echo[i].rev == rev && rev && !strcmp(g_echo[i].key, key)) {
            g_echo[i].rev = 0;
            return 1;
        }
    return 0;
}

static void wire_key(char *out, size_t cap, const char *key)
{
    snprintf(out, cap, "%s/%s", H.prefix, key);
}

uint64_t kv_put_own(const char *key, const char *json)
{
    char wk[512];
    wire_key(wk, sizeof wk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, wk) < 0) { LOG("bad key %s", wk); return 0; }
    z_timestamp_t ts = stamp();
    z_owned_bytes_t payload;
    z_bytes_copy_from_str(&payload, json);
    z_owned_encoding_t enc;
    z_encoding_clone(&enc, z_encoding_application_json());
    z_put_options_t opts;
    z_put_options_default(&opts);
    opts.encoding = z_move(enc);
    opts.timestamp = &ts;
    opts.congestion_control = Z_CONGESTION_CONTROL_BLOCK;
    if (z_put(z_loan(H.session), z_loan(ke), z_move(payload), &opts) < 0)
        LOG("put %s failed", key);
    echo_add(key, ts.time);   /* a router never echoes, but a replayed read may */
    return ts.time;
}

void kv_delete_own(const char *key)
{
    char wk[512];
    wire_key(wk, sizeof wk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, wk) < 0) return;
    z_timestamp_t ts = stamp();
    z_delete_options_t opts;
    z_delete_options_default(&opts);
    opts.timestamp = &ts;
    opts.congestion_control = Z_CONGESTION_CONTROL_BLOCK;
    if (z_delete(z_loan(H.session), z_loan(ke), &opts) < 0) LOG("delete %s failed", key);
}

/* The hub's service token svc/studio-hub/<zid> (a new zid: a new hub process,
   declared once its storage is up), copied to out; 0 when no hub answers. */
int hub_token(char *out, size_t cap)
{
    char k[160];
    ns_key(k, sizeof k, "svc/studio-hub/*");
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, k) < 0) return 0;
    z_owned_closure_reply_t closure;
    z_owned_fifo_handler_reply_t handler;
    z_fifo_channel_reply_new(&closure, &handler, 4);
    z_liveliness_get_options_t opts;
    z_liveliness_get_options_default(&opts);
    opts.timeout_ms = 500;
    if (z_liveliness_get(z_loan(H.session), z_loan(ke), z_move(closure), &opts) < 0) {
        z_drop(z_move(handler));
        return 0;
    }
    int found = 0;
    z_owned_reply_t reply;
    while (z_recv(z_loan(handler), &reply) == Z_OK) {
        if (!found && z_reply_is_ok(z_loan(reply))) {
            z_view_string_t v;
            z_keyexpr_as_view_string(z_sample_keyexpr(z_reply_ok(z_loan(reply))), &v);
            snprintf(out, cap, "%.*s", (int)z_string_len(z_loan(v)), z_string_data(z_loan(v)));
            found = 1;
        }
        z_drop(z_move(reply));
    }
    z_drop(z_move(handler));
    return found;
}

/* ── requests ───────────────────────────────────────────────────────── */
int bus_request(const char *key, const char *json, int timeout_ms,
                yyjson_doc **out, char *err, size_t errcap, int *code)
{
    if (out) *out = NULL;
    if (code) *code = 0;
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, key) < 0) { snprintf(err, errcap, "bad key %s", key); return -1; }
    z_get_options_t opts;
    z_get_options_default(&opts);
    z_owned_bytes_t payload;
    z_owned_encoding_t enc;
    if (json) {
        z_bytes_copy_from_str(&payload, json);
        opts.payload = z_move(payload);
        z_encoding_clone(&enc, z_encoding_application_json());
        opts.encoding = z_move(enc);
    }
    opts.timeout_ms = (uint64_t)timeout_ms;
    z_owned_closure_reply_t closure;
    z_owned_fifo_handler_reply_t handler;
    z_fifo_channel_reply_new(&closure, &handler, 16);
    if (z_get(z_loan(H.session), z_loan(ke), "", z_move(closure), &opts) < 0) {
        z_drop(z_move(handler));
        snprintf(err, errcap, "request %s failed", key);
        if (code) *code = 503;
        return -1;
    }
    int rc = -1;
    z_owned_reply_t reply;
    snprintf(err, errcap, "request \"%s\" timed out or no responders", key);
    if (code) *code = 504;
    if (z_recv(z_loan(handler), &reply) == Z_OK) {
        if (z_reply_is_ok(z_loan(reply))) {
            const z_loaned_sample_t *s = z_reply_ok(z_loan(reply));
            z_owned_string_t str;
            z_bytes_to_string(z_sample_payload(s), &str);
            size_t n = z_string_len(z_loan(str));
            if (out && n) *out = yyjson_read(z_string_data(z_loan(str)), n, 0);
            z_drop(z_move(str));
            rc = 0;
            err[0] = 0;
            if (code) *code = 0;
        } else {
            const z_loaned_reply_err_t *re = z_reply_err(z_loan(reply));
            z_owned_string_t str;
            z_bytes_to_string(z_reply_err_payload(re), &str);
            yyjson_doc *d = yyjson_read(z_string_data(z_loan(str)), z_string_len(z_loan(str)), 0);
            yyjson_val *r = d ? yyjson_doc_get_root(d) : NULL;
            snprintf(err, errcap, "%s", jstr(r, "message", "request failed"));
            if (code) *code = (int)jint(r, "code", 500);
            if (d) yyjson_doc_free(d);
            z_drop(z_move(str));
        }
        z_drop(z_move(reply));
    }
    z_drop(z_move(handler));
    return rc;
}

void bus_publish(const char *key, const char *json)
{
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, key) < 0) return;
    z_owned_bytes_t payload;
    z_bytes_copy_from_str(&payload, json);
    z_owned_encoding_t enc;
    z_encoding_clone(&enc, z_encoding_application_json());
    z_put_options_t opts;
    z_put_options_default(&opts);
    opts.encoding = z_move(enc);
    z_put(z_loan(H.session), z_loan(ke), z_move(payload), &opts);
}

void kv_restore(const char *key, const char *prev, uint64_t rejected)
{
    char exp[32];
    snprintf(exp, sizeof exp, "%llu", (unsigned long long)rejected);
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_strcpy(d, o, "key", key);
    yyjson_doc *pv = prev ? yyjson_read(prev, strlen(prev), 0) : NULL;
    if (pv) yyjson_mut_obj_add_val(d, o, "value", yyjson_val_mut_copy(d, yyjson_doc_get_root(pv)));
    yyjson_mut_obj_add_strcpy(d, o, "expect", exp);
    char *json = yyjson_mut_write(d, 0, NULL);
    yyjson_doc *res = NULL;
    char err[200];
    int code = 0;
    char hk[160];
    ns_key(hk, sizeof hk, pv ? "hub/kv/put" : "hub/kv/delete");
    if (bus_request(hk, json, 5000, &res, err, sizeof err, &code) == 0) {
        const char *rev = jstr(yyjson_doc_get_root(res), "revision", NULL);
        if (rev) {
            uint64_t r = strtoull(rev, NULL, 10);
            echo_add(key, r);
            kv_note_rev(r);
        }
    } else if (code != 409) {
        /* 409: a newer write landed meanwhile — it wins, not an error */
        LOG("restore %s: %s", key, err);
    }
    if (res) yyjson_doc_free(res);
    if (pv) yyjson_doc_free(pv);
    free(json);
    yyjson_mut_doc_free(d);
}

/* ── events ─────────────────────────────────────────────────────────── */
void emit_event(const char *level, const char *code, const char *address, const char *fmt, ...)
{
    char msg[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(msg, sizeof msg, fmt, ap);
    va_end(ap);
    LOG("%s: %s", level, msg);
    yyjson_mut_doc *d = yyjson_mut_doc_new(NULL);
    yyjson_mut_val *o = yyjson_mut_obj(d);
    yyjson_mut_doc_set_root(d, o);
    yyjson_mut_obj_add_str(d, o, "level", level);
    yyjson_mut_obj_add_strcpy(d, o, "message", msg);
    if (code) yyjson_mut_obj_add_str(d, o, "code", code);
    if (address) yyjson_mut_obj_add_strcpy(d, o, "address", address);
    yyjson_mut_obj_add_real(d, o, "time", floor(hub_now_ms()));
    char *json = yyjson_mut_write(d, 0, NULL);
    bus_publish("event/dmx/error", json);
    free(json);
    yyjson_mut_doc_free(d);
}

/* ── yyjson helpers ─────────────────────────────────────────────────── */
double jnum(yyjson_val *o, const char *k, double def)
{
    yyjson_val *v = o ? yyjson_obj_get(o, k) : NULL;
    return v && yyjson_is_num(v) ? yyjson_get_num(v) : def;
}
long long jint(yyjson_val *o, const char *k, long long def)
{
    yyjson_val *v = o ? yyjson_obj_get(o, k) : NULL;
    if (!v || !yyjson_is_num(v)) return def;
    return (long long)llround(yyjson_get_num(v));
}
int jbool(yyjson_val *o, const char *k, int def)
{
    yyjson_val *v = o ? yyjson_obj_get(o, k) : NULL;
    return v && yyjson_is_bool(v) ? (yyjson_get_bool(v) ? 1 : 0) : def;
}
const char *jstr(yyjson_val *o, const char *k, const char *def)
{
    yyjson_val *v = o && yyjson_is_obj(o) ? yyjson_obj_get(o, k) : NULL;
    return v && yyjson_is_str(v) ? yyjson_get_str(v) : def;
}
dmx_id_t seg_id(const char *s, size_t n)
{
    if (!n || n > 9) return 0;
    unsigned long v = 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
        v = v * 10 + (unsigned long)(s[i] - '0');
    }
    if (n > 1 && s[0] == '0') return 0;     /* one spelling per id */
    return (dmx_id_t)v;
}
