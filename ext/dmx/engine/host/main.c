/* main.c — dmx-host: environment, the zenoh-pico session, declarations,
 * the event queue, the tick loop and the Art-Net/sACN output (see host.h).
 *
 * Started by the hub with STUDIO_EXTENSION (JSON: id, version, dir,
 * config), STUDIO_ZENOH_URL, STUDIO_NAMESPACE, STUDIO_FILES_DIR,
 * STUDIO_FILES_TOKEN and STUDIO_HTTP_URL. Stops on stdin EOF, a put to
 * ext/dmx/shutdown, SIGTERM or SIGINT. */
#include "host.h"
#include "artnet.h"
#include "sacn.h"

#include <errno.h>
#include <signal.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

host_t H;

/* ── the event queue: zenoh callbacks → the main thread ─────────────── */
enum { EV_KV, EV_QUERY, EV_QF, EV_WAKE, EV_HUB };

/* "survivesHub": the hub sets STUDIO_SURVIVE_HUB=1, and stdin EOF (the hub
   died) does not stop the lights: the session reconnects to the next hub,
   which adopts this process, and hub_watch writes the outputs again. */
static int g_survive;
typedef struct ev {
    int       type;
    char     *key;          /* KV: without the prefix; query: the query's key */
    char     *payload;
    size_t    len;
    uint64_t  rev;
    int       del;
    z_owned_query_t q;
    struct ev *next;
} ev_t;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_cv;
static ev_t *g_head, *g_tail;

static void push(ev_t *e)
{
    pthread_mutex_lock(&g_mu);
    if (g_tail) g_tail->next = e; else g_head = e;
    g_tail = e;
    pthread_cond_signal(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

static void wake(void)
{
    pthread_mutex_lock(&g_mu);
    pthread_cond_signal(&g_cv);
    pthread_mutex_unlock(&g_mu);
}

static ev_t *pop_until(int64_t deadline_us)
{
    pthread_mutex_lock(&g_mu);
    while (!g_head && !H.stop) {
        int64_t now = mono_us();
        if (now >= deadline_us) break;
        struct timespec ts;
#ifdef __APPLE__
        int64_t wait = deadline_us - now;
        ts.tv_sec = wait / 1000000;
        ts.tv_nsec = (long)(wait % 1000000) * 1000;
        pthread_cond_timedwait_relative_np(&g_cv, &g_mu, &ts);
#else
        clock_gettime(CLOCK_MONOTONIC, &ts);
        int64_t at = (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000 + (deadline_us - now);
        ts.tv_sec = at / 1000000;
        ts.tv_nsec = (long)(at % 1000000) * 1000;
        pthread_cond_timedwait(&g_cv, &g_mu, &ts);
#endif
    }
    ev_t *e = g_head;
    if (e) {
        g_head = e->next;
        if (!g_head) g_tail = NULL;
    }
    pthread_mutex_unlock(&g_mu);
    return e;
}

static void ev_free(ev_t *e)
{
    free(e->key);
    free(e->payload);
    free(e);
}

static char *view_str(const z_loaned_keyexpr_t *ke)
{
    z_view_string_t v;
    z_keyexpr_as_view_string(ke, &v);
    size_t n = z_string_len(z_loan(v));
    char *s = malloc(n + 1);
    memcpy(s, z_string_data(z_loan(v)), n);
    s[n] = 0;
    return s;
}

static char *bytes_str(const z_loaned_bytes_t *b, size_t *len)
{
    z_owned_string_t s;
    if (!b || z_bytes_to_string(b, &s) < 0) { *len = 0; return calloc(1, 1); }
    size_t n = z_string_len(z_loan(s));
    char *out = malloc(n + 1);
    if (n) memcpy(out, z_string_data(z_loan(s)), n);
    out[n] = 0;
    z_drop(z_move(s));
    *len = n;
    return out;
}

/* ── the session namespace ─────────────────────────────────────────────────────
   zenoh-pico has no namespace setting: keys are composed with it here and stripped from what arrives. */
void ns_key(char *out, size_t cap, const char *key)
{
    if (H.ns[0]) snprintf(out, cap, "%s/%s", H.ns, key);
    else snprintf(out, cap, "%s", key);
}

/* The local part of a wire key: "<ns>/<key>" → "<key>" (unchanged without a namespace). */
static const char *local_key(const char *key)
{
    size_t nl = strlen(H.ns);
    return (nl && !strncmp(key, H.ns, nl) && key[nl] == '/') ? key + nl + 1 : key;
}

static ev_t *sample_ev(int type, z_loaned_sample_t *s)
{
    ev_t *e = calloc(1, sizeof *e);
    e->type = type;
    char *full = view_str(z_sample_keyexpr(s));
    size_t pl = strlen(H.prefix);
    if (type == EV_KV && !strncmp(full, H.prefix, pl) && full[pl] == '/') {
        e->key = strdup(full + pl + 1);
        free(full);
    } else if (type != EV_KV) {
        e->key = strdup(local_key(full));
        free(full);
    } else e->key = full;
    e->del = z_sample_kind(s) == Z_SAMPLE_KIND_DELETE;
    e->payload = bytes_str(e->del ? NULL : z_sample_payload(s), &e->len);
    const z_timestamp_t *ts = z_sample_timestamp(s);
    e->rev = ts ? z_timestamp_ntp64_time(ts) : 0;
    return e;
}

static void on_kv(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_KV, s)); }
static void on_qf(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_QF, s)); }
static void on_shutdown(z_loaned_sample_t *s, void *arg) { (void)s; (void)arg; H.stop = 1; wake(); }

static void on_query(z_loaned_query_t *q, void *arg)
{
    (void)arg;
    ev_t *e = calloc(1, sizeof *e);
    e->type = EV_QUERY;
    char *raw = view_str(z_query_keyexpr(q));
    e->key = strdup(local_key(raw));
    free(raw);
    e->payload = bytes_str(z_query_payload(q), &e->len);
    z_query_clone(&e->q, q);
    push(e);
}

static void on_signal(int sig) { (void)sig; H.stop = 1; }

static void *stdin_watch(void *arg)
{
    (void)arg;
    char buf[256];
    for (;;) {
        ssize_t n = read(0, buf, sizeof buf);
        if (n == 0 || (n < 0 && errno != EINTR)) break;
    }
    if (g_survive) {
        LOG("stdin closed (the hub is gone): staying on air for the next hub");
        return NULL;
    }
    H.stop = 1;
    wake();
    return NULL;
}

/* Off the output thread, so a hub that is down never stalls a DMX frame: every
   second, which hub is up (a new one gets the outputs again, EV_HUB); every
   15 s, a hub clock sample. Requests time out in 500 ms, so a stop is quick. */
static void *hub_watch(void *arg)
{
    (void)arg;
    char seen[160] = "", now[160];
    int64_t clock_at = mono_us() + 15 * 1000000LL;
    while (!H.stop) {
        if (hub_token(now, sizeof now)) {
            if (seen[0] && strcmp(seen, now)) {
                hub_clock_sample(3, 500);
                ev_t *e = calloc(1, sizeof *e);
                e->type = EV_HUB;
                push(e);
            }
            snprintf(seen, sizeof seen, "%s", now);
        }
        if (!H.stop && mono_us() >= clock_at) {
            hub_clock_sample(1, 500);
            clock_at = mono_us() + 15 * 1000000LL;
        }
        for (int i = 0; i < 10 && !H.stop; i++) usleep(100000);
    }
    return NULL;
}

/* A new hub's storage holds only what was saved to disk: put back the read-only
   outputs this process wrote (live cuelists, timecode, status). */
static void rewrite_output(entry_t *e, void *arg)
{
    if (!e->output) return;
    e->rev = kv_put_own(e->key, e->raw);
    kv_note_rev(e->rev);
    (*(int *)arg)++;
}

/* ── declarations ───────────────────────────────────────────────────── */
#define MAX_DECL 16
static z_owned_subscriber_t g_subs[4];
static int g_nsubs;
static z_owned_queryable_t g_qables[MAX_DECL];
static int g_nqables;
static z_owned_liveliness_token_t g_token;
static int g_have_token;

static int subscribe(const char *key, void (*fn)(z_loaned_sample_t *, void *))
{
    char nk[256];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) < 0) return -1;
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, fn, NULL, NULL);
    if (z_declare_subscriber(z_loan(H.session), &g_subs[g_nsubs], z_loan(ke), z_move(cb), NULL) < 0) {
        LOG("cannot subscribe to %s", nk);
        return -1;
    }
    g_nsubs++;
    return 0;
}

static int serve(const char *key)
{
    char nk[256];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    if (g_nqables >= MAX_DECL || z_view_keyexpr_from_str(&ke, nk) < 0) return -1;
    z_owned_closure_query_t cb;
    z_closure_query(&cb, on_query, NULL, NULL);
    if (z_declare_queryable(z_loan(H.session), &g_qables[g_nqables], z_loan(ke), z_move(cb), NULL) < 0) {
        LOG("cannot serve %s", nk);
        return -1;
    }
    g_nqables++;
    return 0;
}

/* ── startup replay: get <prefix>/dmx/(everything) ─────────────────────────────── */
typedef struct { char *key; char *raw; uint64_t rev; int rank; } rep_t;

static int cmp_rep(const void *a, const void *b)
{
    const rep_t *x = a, *y = b;
    if (x->rank != y->rank) return x->rank - y->rank;
    return strcmp(x->key, y->key);
}

static int replay(void)
{
    char sel[128];
    snprintf(sel, sizeof sel, "%s/dmx/**", H.prefix);
    z_view_keyexpr_t ke;
    z_view_keyexpr_from_str(&ke, sel);
    z_get_options_t opts;
    z_get_options_default(&opts);
    opts.timeout_ms = 10000;
    opts.consolidation = z_query_consolidation_none();
    z_owned_closure_reply_t closure;
    z_owned_fifo_handler_reply_t handler;
    z_fifo_channel_reply_new(&closure, &handler, 256);
    if (z_get(z_loan(H.session), z_loan(ke), "", z_move(closure), &opts) < 0) {
        z_drop(z_move(handler));
        LOG("cannot read the KV storage");
        return -1;
    }
    size_t cap = 256, n = 0;
    rep_t *reps = malloc(cap * sizeof *reps);
    z_owned_reply_t reply;
    while (z_recv(z_loan(handler), &reply) == Z_OK) {
        if (z_reply_is_ok(z_loan(reply))) {
            const z_loaned_sample_t *s = z_reply_ok(z_loan(reply));
            char *full = view_str(z_sample_keyexpr(s));
            size_t pl = strlen(H.prefix);
            if (!strncmp(full, H.prefix, pl) && full[pl] == '/') {
                if (n == cap) reps = realloc(reps, (cap *= 2) * sizeof *reps);
                size_t len;
                reps[n].key = strdup(full + pl + 1);
                reps[n].raw = bytes_str(z_sample_payload(s), &len);
                const z_timestamp_t *ts = z_sample_timestamp(s);
                reps[n].rev = ts ? z_timestamp_ntp64_time(ts) : 0;
                reps[n].rank = rec_rank(reps[n].key);
                n++;
            }
            free(full);
        }
        z_drop(z_move(reply));
    }
    z_drop(z_move(handler));
    qsort(reps, n, sizeof *reps, cmp_rep);
    for (size_t i = 0; i < n; i++) {
        entry_t *e = kv_find(reps[i].key);
        if (!e || reps[i].rev > e->rev) rec_put(reps[i].key, reps[i].raw, reps[i].rev, 1);
        free(reps[i].key);
        free(reps[i].raw);
    }
    free(reps);
    LOG("restored %zu key(s)", n);
    return 0;
}

/* ── Art-Net / sACN ─────────────────────────────────────────────────── */
static artnet_node_t *g_art;
static int g_sacn_up;           /* 1 up, -1 failed */
static uint8_t g_seq[CAP_IFACES];

static void outputs(void)
{
    dmx_show_engine_t *se = tree_engine(H.tree);
    dmx_show_t *S = tree_show(H.tree);
    static uint8_t frames[CAP_IFACES][512];
    static sacn_route_t routes[CAP_IFACES];
    const uint8_t *fp[CAP_IFACES];
    int nr = 0;
    for (int i = 0; se && i < S->n_ifaces; i++) {
        iface_t *f = &S->interfaces[i];
        if (!f->enabled) continue;
        int art = H.artnet_on && (!strcmp(f->protocol, "artnet") || !strcmp(f->protocol, "both"));
        int sacn = H.sacn_on && (!strcmp(f->protocol, "sacn") || !strcmp(f->protocol, "both"));
        if (!art && !sacn) continue;
        if (dmx_show_wire_u8(se, f->universe, frames[i]) != 0) memset(frames[i], 0, 512);
        if (art) {
            if (!g_art) g_art = artnet_create();
            if (g_art) {
                uint8_t pkt[ARTNET_DMX_LEN];
                g_seq[i] = (uint8_t)(g_seq[i] % 255 + 1);
                size_t n = artnet_build_dmx(pkt, g_seq[i], f->net, f->subnet, f->art_uni, frames[i]);
                uint32_t dst = artnet_parse_ip(f->host, artnet_parse_ip(ARTNET_BCAST_IP, 0));
                artnet_send(g_art, dst, f->dst_port ? f->dst_port : ARTNET_PORT, pkt, n);
            }
        }
        if (sacn) {
            sacn_route_t *r = &routes[nr];
            memset(r, 0, sizeof *r);
            r->e131_uni = sacn_uni_from_artnet(f->net, f->subnet, f->art_uni);
            r->unicast = f->host[0] && strcmp(f->host, ARTNET_BCAST_IP) && strcmp(f->host, "255.255.255.255");
            if (r->unicast) snprintf(r->host, sizeof r->host, "%s", f->host);
            fp[nr++] = frames[i];
        }
    }
    if (nr && !g_sacn_up) {
        g_sacn_up = sacn_output_init() == 0 ? 1 : -1;
        if (g_sacn_up < 0) LOG("sACN output unavailable");
    }
    if (g_sacn_up > 0) sacn_output_tick(routes, nr, fp);
    if (g_art) artnet_drain_polls(g_art);
}

/* ── env ────────────────────────────────────────────────────────────── */
static const char *env(const char *k, const char *def)
{
    const char *v = getenv(k);
    return v && *v ? v : def;
}

static int read_env(void)
{
    const char *ext = getenv("STUDIO_EXTENSION");
    const char *ns = env("STUDIO_NAMESPACE", "");
    snprintf(H.ns, sizeof H.ns, "%s", ns);
    snprintf(H.prefix, sizeof H.prefix, "%s%skv", ns[0] ? ns : "", ns[0] ? "/" : "");
    snprintf(H.files_dir, sizeof H.files_dir, "%s", env("STUDIO_FILES_DIR", "files"));
    snprintf(H.http_url, sizeof H.http_url, "%s", env("STUDIO_HTTP_URL", "http://127.0.0.1:8080"));
    snprintf(H.files_token, sizeof H.files_token, "%s", env("STUDIO_FILES_TOKEN", ""));
    snprintf(H.version, sizeof H.version, "0.0.0");
    H.tick_hz = 44;
    H.compile_ms = 50;
    H.artnet_on = H.sacn_on = 1;
    yyjson_doc *d = ext ? yyjson_read(ext, strlen(ext), 0) : NULL;
    if (!d) { LOG("STUDIO_EXTENSION is missing: dmx-host is started by the studio hub"); return -1; }
    yyjson_val *r = yyjson_doc_get_root(d);
    snprintf(H.ext_dir, sizeof H.ext_dir, "%s", jstr(r, "dir", "."));
    snprintf(H.version, sizeof H.version, "%s", jstr(r, "version", "0.0.0"));
    yyjson_val *c = yyjson_obj_get(r, "config");
    double hz = jnum(c, "tickHz", 44);
    H.tick_hz = hz >= 1 && hz <= 1000 ? hz : 44;
    H.compile_ms = (int)jint(c, "compileMs", 50);
    H.artnet_on = jbool(c, "artnet", 1);
    H.sacn_on = jbool(c, "sacn", 1);
    yyjson_doc_free(d);
    return 0;
}

/* ── main ───────────────────────────────────────────────────────────── */
static void handle(ev_t *e)
{
    switch (e->type) {
    case EV_KV:
        if (e->del) rec_delete(e->key, e->rev, 0);
        else rec_put(e->key, e->payload, e->rev, 0);
        break;
    case EV_QF: {
        /* one MTC quarter-frame byte (a JSON number) */
        char *end;
        double b = strtod(e->payload, &end);
        if (end != e->payload) {
            char err[160];
            tree_val_t v = tree_int((long long)b);
            if (tree_apply(H.tree, "/timecode/qf", &v, err, sizeof err) < 0) LOG("qf: %s", err);
        }
        break;
    }
    case EV_QUERY:
        cmd_handle(e->key, e->payload, e->len, &e->q);
        z_drop(z_move(e->q));
        break;
    case EV_HUB: {
        int n = 0;
        kv_each("dmx/", rewrite_output, &n);
        LOG("a new hub is up: wrote %d read-only output(s) again", n);
        break;
    }
    default: break;
    }
}

int main(void)
{
    setvbuf(stderr, NULL, _IOLBF, 0);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    g_survive = getenv("STUDIO_SURVIVE_HUB") && !strcmp(getenv("STUDIO_SURVIVE_HUB"), "1");
#ifndef __APPLE__
    pthread_condattr_t ca;
    pthread_condattr_init(&ca);
    pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
    pthread_cond_init(&g_cv, &ca);
#else
    pthread_cond_init(&g_cv, NULL);
#endif
    if (read_env() < 0) return 2;
    char mpath[1100], err[300];
    snprintf(mpath, sizeof mpath, "%s/manifest.json", H.ext_dir);
    if (schema_load(mpath, err, sizeof err) < 0) { LOG("%s", err); return 2; }

    const char *url = env("STUDIO_ZENOH_URL", "tcp/127.0.0.1:7447");
    z_owned_config_t cfg;
    z_config_default(&cfg);
    zp_config_insert(z_loan_mut(cfg), Z_CONFIG_MODE_KEY, "client");
    zp_config_insert(z_loan_mut(cfg), Z_CONFIG_CONNECT_KEY, url);
    zp_config_insert(z_loan_mut(cfg), Z_CONFIG_MULTICAST_SCOUTING_KEY, "false");
    if (z_open(&H.session, z_move(cfg), NULL) < 0) { LOG("cannot connect to the hub at %s", url); return 1; }
    /* The session's Zenoh id as Zenoh spells it (hex, most significant byte first, no leading zeros): the
     * router's admin space names this session's queryables by it, so the service token can name them. */
    {
        z_id_t zid = z_info_zid(z_loan(H.session));
        char *p = H.svc_id;
        for (int i = 15; i >= 0; i--) p += sprintf(p, "%02x", zid.id[i]);
        size_t lead = strspn(H.svc_id, "0");
        if (lead == strlen(H.svc_id)) lead--;
        memmove(H.svc_id, H.svc_id + lead, strlen(H.svc_id + lead) + 1);
    }

    H.tree = tree_create();
    tree_set_compile_policy(H.tree, H.compile_ms >= 0 ? H.compile_ms : 50);
    tree_set_callbacks(H.tree, rec_on_current, rec_on_compiled, NULL);
    hub_clock_sample(5, 2000);

    /* subscribe first, then read: a write between the two is queued and
       ordered by revision */
    char sel[128];
    snprintf(sel, sizeof sel, "%s/dmx/**", H.prefix);
    if (subscribe(sel, on_kv) < 0) return 1;
    if (replay() < 0) return 1;
    tree_compile(H.tree);
    H.ready = 1;

    subscribe("ext/dmx/shutdown", on_shutdown);
    subscribe("dmx/timecode/qf", on_qf);
    static const char *cmds[] = { "go", "back", "off", "release", "blackout", "save", "load" };
    for (size_t i = 0; i < sizeof cmds / sizeof *cmds; i++) {
        char k[64];
        snprintf(k, sizeof k, "command/dmx/%s", cmds[i]);
        serve(k);
    }
    serve("dmx/shows");
    serve("dmx/import");

    pthread_t th, hub_th;
    pthread_create(&th, NULL, stdin_watch, NULL);
    pthread_detach(th);
    pthread_create(&hub_th, NULL, hub_watch, NULL);

    /* The service token svc/dmx/<session zid>: a name for this session's queryables (listed with the router's
       admin space) and the ready signal the hub waits for, so it is declared once everything is served. */
    char tok[64], ntok[128];
    snprintf(tok, sizeof tok, "svc/dmx/%s", H.svc_id);
    ns_key(ntok, sizeof ntok, tok);
    z_view_keyexpr_t tke;
    z_view_keyexpr_from_str(&tke, ntok);
    if (z_liveliness_declare_token(z_loan(H.session), &g_token, z_loan(tke), NULL) == 0) g_have_token = 1;
    LOG("dmx-host %s up (%s, tick %.0f Hz)", H.version, url, H.tick_hz);

    int64_t period = (int64_t)(1e6 / H.tick_hz);
    int64_t next = mono_us(), last = next;
    while (!H.stop) {
        ev_t *e = pop_until(next);
        if (e) { handle(e); ev_free(e); continue; }
        if (H.stop) break;
        int64_t now = mono_us();
        if (now < next) continue;
        tree_frame(H.tree, (uint64_t)(now - last), now);
        last = now;
        rec_frame();
        outputs();
        next += period;
        if (next < now) next = now + period;       /* fell behind: do not burst */
    }

    LOG("stopping");
    pthread_join(hub_th, NULL); /* its requests use the session dropped below */
    /* answer what is still queued, so no caller waits for a timeout */
    for (ev_t *e; (e = pop_until(0));) {
        if (e->type == EV_QUERY) z_drop(z_move(e->q));
        ev_free(e);
    }
    if (g_have_token) z_liveliness_undeclare_token(z_move(g_token));
    for (int i = 0; i < g_nqables; i++) z_undeclare_queryable(z_move(g_qables[i]));
    for (int i = 0; i < g_nsubs; i++) z_undeclare_subscriber(z_move(g_subs[i]));
    if (g_art) artnet_destroy(g_art);
    if (g_sacn_up > 0) sacn_output_deinit();
    z_drop(z_move(H.session));
    tree_destroy(H.tree);
    return 0;
}
