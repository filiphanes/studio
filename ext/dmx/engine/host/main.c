/* main.c — dmx-host: environment, the zenoh-pico session, declarations,
 * the event queue, the tick loop and the Art-Net/sACN output (see host.h).
 *
 * Started by the hub with STUDIO_EXTENSION (JSON: id, version, dir,
 * config), STUDIO_ZENOH_URL, STUDIO_NAMESPACE and STUDIO_NAME (its agent's
 * name); as a service (an ESP32 node) with none of them but the URL. It
 * reads no file but its manifest when an agent gives it a folder.
 * Stops on a put to ext/dmx/@shutdown naming this process ({ pid, agent }),
 * SIGTERM or SIGINT. It outlives its agent (docs/MESH.md "Local launch"): it
 * holds run/<agent>/dmx/<pid>, so the agent's next run adopts it, and
 * when a new agent is up it puts every key it holds there again, each with
 * the time it was written; what another engine wrote later stays, and this
 * one starts over with it (hub_watch reads the storage, compare_stored decides).
 *
 * One engine runs per show: every agent with dmx enabled starts one, and
 * the elected one runs (lead.c). The others stand by (no output, no keys, no
 * queryables) and take over from their hub's copy of the keys when it goes. One that
 * runs and sees a better one (the two sides of a network split meeting again)
 * exits with 3, and its agent starts it again as a standby. One that loses its
 * hub while another engine stands by stops sending, since that one takes over. */
#include "host.h"
#include "artnet.h"
#include "sacn.h"

#if defined(__unix__) || defined(__APPLE__)
#include <signal.h>
#include <unistd.h>
#define HOST_PID() ((long)getpid())
#else
#define HOST_PID() 0L               /* no processes: a device is stopped by its own means */
#endif

host_t H;

/* ── the event queue: zenoh callbacks → the main thread ─────────────── */
enum { EV_QUERY, EV_QF, EV_FRAME, EV_FOLLOW, EV_PLAY, EV_PLAYS, EV_SOURCE, EV_SOURCED, EV_WAKE, EV_HUB };

typedef struct ev {
    int       type;
    char     *key;          /* the query's or sample's key, without the namespace */
    char     *params;       /* a query's selector parameters */
    char     *payload;
    size_t    len;
    uint64_t  rev;
    int       del;
    z_owned_query_t q;
    double    at;           /* a scheduled request: its startAt (hub ms) */
    int64_t   due;          /* and when it runs (mono_us); of EV_PLAYS: when they were read */
    struct ev *next;
} ev_t;

/* zenoh-pico's lock and condition variable: its platform layer is the
   host's (on macOS its timed wait is relative, as the clock is monotonic). */
static z_owned_mutex_t   g_mu;
static z_owned_condvar_t g_cv;
static ev_t *g_head, *g_tail;

static void push(ev_t *e)
{
    z_mutex_lock(z_loan_mut(g_mu));
    if (g_tail) g_tail->next = e; else g_head = e;
    g_tail = e;
    z_condvar_signal(z_loan_mut(g_cv));
    z_mutex_unlock(z_loan_mut(g_mu));
}

static void wake(void)
{
    z_mutex_lock(z_loan_mut(g_mu));
    z_condvar_signal(z_loan_mut(g_cv));
    z_mutex_unlock(z_loan_mut(g_mu));
}

static ev_t *pop_until(int64_t deadline_us)
{
    z_mutex_lock(z_loan_mut(g_mu));
    while (!g_head && !H.stop) {
        int64_t now = mono_us();
        if (now >= deadline_us) break;
        z_clock_t at = z_clock_now();
        z_clock_advance_us(&at, (unsigned long)(deadline_us - now));
        z_condvar_wait_until(z_loan_mut(g_cv), z_loan_mut(g_mu), &at);
    }
    ev_t *e = g_head;
    if (e) {
        g_head = e->next;
        if (!g_head) g_tail = NULL;
    }
    z_mutex_unlock(z_loan_mut(g_mu));
    return e;
}

static void ev_free(ev_t *e)
{
    free(e->key);
    free(e->params);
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
const char *local_key(const char *key)
{
    size_t nl = strlen(H.ns);
    return (nl && !strncmp(key, H.ns, nl) && key[nl] == '/') ? key + nl + 1 : key;
}

static ev_t *sample_ev(int type, const z_loaned_sample_t *s)
{
    ev_t *e = calloc(1, sizeof *e);
    e->type = type;
    char *full = view_str(z_sample_keyexpr(s));
    e->key = strdup(local_key(full));
    free(full);
    e->del = z_sample_kind(s) == Z_SAMPLE_KIND_DELETE;
    e->payload = bytes_str(e->del ? NULL : z_sample_payload(s), &e->len);
    const z_timestamp_t *ts = z_sample_timestamp(s);
    e->rev = ts ? z_timestamp_ntp64_time(ts) : 0;
    return e;
}

static void on_qf(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_QF, s)); }
/* A frame of an effect's colors. */
static void on_frame(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_FRAME, s)); }
/* A value for a field of an effect that follows another one (follow): a number, a deletion gives the field back. */
#define FOLLOWED "dmx/effect/*/@follow/**"
static void on_follow(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_FOLLOW, s)); }
static void on_followed(z_loaned_reply_t *r, void *arg)
{ (void)arg; if (z_reply_is_ok(r)) push(sample_ev(EV_FOLLOW, z_reply_ok(r))); }
/* What holds values anywhere in the show (holds.c). */
static void on_play(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_PLAY, s)); }
/* A key that a formula reads, and what a storage holds of it. */
static void on_source(z_loaned_sample_t *s, void *arg) { (void)arg; push(sample_ev(EV_SOURCE, s)); }
static void on_sourced(z_loaned_reply_t *r, void *arg)
{ (void)arg; if (z_reply_is_ok(r)) push(sample_ev(EV_SOURCE, z_reply_ok(r))); }
/* The last answer has come, or none in time. */
static void on_asked(void *key)
{
    ev_t *e = calloc(1, sizeof *e);
    e->type = EV_SOURCED;
    e->key = key;
    push(e);
}
/* A put on ext/dmx/@shutdown names the process it stops, { pid, agent }: every
   engine of the show hears it, and another machine's engine ignores it. */
static int shutdown_is_mine(const char *json, size_t len)
{
    const char *agent = getenv("STUDIO_NAME");
    yyjson_doc *d = json ? yyjson_read(json, len, 0) : NULL;
    if (!d) return 0;
    yyjson_val *r = yyjson_doc_get_root(d);
    yyjson_val *pid = yyjson_obj_get(r, "pid"), *who = yyjson_obj_get(r, "agent");
    int mine = yyjson_is_uint(pid) && yyjson_get_uint(pid) == (uint64_t)HOST_PID()
        && agent && yyjson_is_str(who) && !strcmp(yyjson_get_str(who), agent);
    yyjson_doc_free(d);
    return mine;
}

static void on_shutdown(z_loaned_sample_t *s, void *arg)
{
    (void)arg;
    size_t len;
    char *json = bytes_str(z_sample_payload(s), &len);
    int mine = shutdown_is_mine(json, len);
    free(json);
    if (!mine) return;
    H.stop = 1;
    wake();
}

static void on_query(z_loaned_query_t *q, void *arg)
{
    (void)arg;
    ev_t *e = calloc(1, sizeof *e);
    e->type = EV_QUERY;
    char *raw = view_str(z_query_keyexpr(q));
    e->key = strdup(local_key(raw));
    free(raw);
    z_view_string_t params;
    z_query_parameters(q, &params);
    size_t pn = z_string_len(z_loan(params));
    e->params = malloc(pn + 1);
    if (pn) memcpy(e->params, z_string_data(z_loan(params)), pn);
    e->params[pn] = 0;
    e->payload = bytes_str(z_query_payload(q), &e->len);
    z_query_clone(&e->q, q);
    push(e);
}

#if defined(__unix__) || defined(__APPLE__)
static void on_signal(int sig) { (void)sig; H.stop = 1; }
#endif

static const char *const OWN[] = { "dmx/", "held/dmx/" };    /* the keys this process alone writes */

/* One read of the storages. zenoh-pico's own thread brings the replies, and may still do so when the reader has left:
   it never waits for the reader, and whoever comes last frees this. */
typedef struct {
    const char *prefix;
    void (*take)(const char *key, uint64_t rev, const z_loaned_bytes_t *value, void *arg);
    void *arg;
    int failed, over, left;     /* under g_mu */
} read_t;

static void on_stored(z_loaned_reply_t *reply, void *arg)
{
    read_t *r = arg;
    z_mutex_lock(z_loan_mut(g_mu));
    if (!z_reply_is_ok(reply)) {
        r->failed = 1;
    } else if (!r->left) {
        const z_loaned_sample_t *s = z_reply_ok(reply);
        const z_timestamp_t *ts = z_sample_timestamp(s);
        char *full = view_str(z_sample_keyexpr(s));
        const char *key = local_key(full);
        if (!strncmp(key, r->prefix, strlen(r->prefix))) r->take(key, ts ? z_timestamp_ntp64_time(ts) : 0, z_sample_payload(s), r->arg);
        free(full);
    }
    z_mutex_unlock(z_loan_mut(g_mu));
}

static void on_read_over(void *arg)
{
    read_t *r = arg;
    z_mutex_lock(z_loan_mut(g_mu));
    r->over = 1;
    int left = r->left;
    z_mutex_unlock(z_loan_mut(g_mu));
    if (left) free(r);
}

/* Gives `take` each key that the hub's storages hold under `prefix`. Returns whether those are all: a failed read is
   not an empty one (docs/MESH.md "KV"). A storage holds its whole domain, so one error among the replies says that keys
   are missing. A link that is lost leaves no error, neither this engine's nor one between two hubs: the get just ends,
   when its time is up or before. The token of the hub that was answering goes first, though (lead_t.gone). */
static int read_stored(const char *prefix, int timeout_ms, void (*take)(const char *key, uint64_t rev, const z_loaned_bytes_t *value, void *arg), void *arg)
{
    lead_t v;
    lead_view(&v);
    if (!v.hub) return 0;
    const unsigned gone = v.gone;
    const int64_t until = mono_us() + (timeout_ms - 10) * 1000LL; /* zenoh-pico may end it a millisecond early */
    char sel[128], all[64];
    snprintf(all, sizeof all, "%s**", prefix);
    ns_key(sel, sizeof sel, all);
    z_view_keyexpr_t ke;
    z_view_keyexpr_from_str(&ke, sel);
    z_get_options_t opts;
    z_get_options_default(&opts);
    opts.timeout_ms = (uint64_t)timeout_ms;
    opts.consolidation = z_query_consolidation_none();
    read_t *r = calloc(1, sizeof *r);
    *r = (read_t){ .prefix = prefix, .take = take, .arg = arg };
    z_owned_closure_reply_t cb;
    z_closure_reply(&cb, on_stored, on_read_over, r);
    int lost = z_get(z_loan(H.session), z_loan(ke), "", z_move(cb), &opts) < 0; /* and on_read_over is called */
    for (int over = 0; !over && !lost;) {
        z_sleep_ms(5);
        z_mutex_lock(z_loan_mut(g_mu));
        over = r->over;
        z_mutex_unlock(z_loan_mut(g_mu));
        lead_view(&v);
        lost = H.stop || v.gone != gone;
    }
    z_mutex_lock(z_loan_mut(g_mu));
    int over = r->over, whole = !lost && !r->failed && mono_us() < until;
    r->left = 1;
    z_mutex_unlock(z_loan_mut(g_mu));
    if (over) free(r);
    return whole;
}

/* What is read off the output thread, for that thread: "<revision> <key>\n" for each key, or with the values
   "<revision> <key>\0<value>\0". */
typedef struct { char *text; size_t len, cap; } list_t;

static void list_add(list_t *l, uint64_t rev, const char *key, const char *value, size_t vn)
{
    while (l->len + strlen(key) + vn + 26 > l->cap) l->text = realloc(l->text, l->cap *= 2);
    l->len += (size_t)sprintf(l->text + l->len, value ? "%llu %s" : "%llu %s\n", (unsigned long long)rev, key);
    if (value) l->len += (size_t)sprintf(l->text + l->len + 1, "%s", value) + 2;
}
static void list_key(const char *key, uint64_t rev, const z_loaned_bytes_t *value, void *arg)
{
    (void)value;
    list_add(arg, rev, key, NULL, 0);
}
static void list_value(const char *key, uint64_t rev, const z_loaned_bytes_t *value, void *arg)
{
    size_t vn;
    char *v = bytes_str(value, &vn);
    list_add(arg, rev, key, v, vn);
    free(v);
}

/* What the storages hold of this process's keys; NULL when the read fails. */
static char *stored_keys(size_t *len)
{
    list_t l = { calloc(1, 4096), 0, 4096 };
    int whole = read_stored(OWN[0], 5000, list_key, &l) && read_stored(OWN[1], 5000, list_key, &l);
    *len = l.len;
    if (whole) return l.text;
    free(l.text);
    return NULL;
}

/* The playbacks there are, for the main thread; `only`: there are no others. */
static void ask_plays(int only)
{
    list_t l = { calloc(1, 1024), 0, 1024 };
    ev_t *e = calloc(1, sizeof *e);
    e->type = EV_PLAYS;
    e->due = mono_us();
    e->del = read_stored("playback/", 5000, list_value, &l) && only; /* a failed read: some may be missing */
    e->payload = l.text;
    e->len = l.len;
    push(e);
}

/* The values that fields follow now: they are not stored, whoever sends them (ext/logic) answers. */
static void ask_followed(void)
{
    char sel[128];
    ns_key(sel, sizeof sel, FOLLOWED);
    z_view_keyexpr_t ke;
    z_view_keyexpr_from_str(&ke, sel);
    z_get_options_t opts;
    z_get_options_default(&opts);
    opts.timeout_ms = 5000;
    opts.target = Z_QUERY_TARGET_ALL;
    opts.consolidation = z_query_consolidation_none();
    z_owned_closure_reply_t cb;
    z_closure_reply(&cb, on_followed, NULL, NULL);
    if (z_get(z_loan(H.session), z_loan(ke), "", z_move(cb), &opts) < 0) LOG("cannot ask for the followed values");
}

/* Off the output thread, so a hub that is down never stalls a DMX frame: every
   second, whether to compare the keys with the storage (EV_HUB): when there is news (lead_t.news), while some were
   missing there, and LOOK_AGAIN_US after a start, news or a failed read, as storages that meet exchange what they have
   within Zenoh's 10 s interval; and whether a hub is back (after a while without one, what fields follow may have changed); every
   15 s, a hub clock sample. Requests time out in 500 ms, so a stop is quick. */
static volatile int g_rivals;   /* other engines of the show, when it last knew (still_ours) */
static volatile int g_cut;      /* the hub has closed the link (hub_watch) */
static unsigned g_drops;        /* lead_t.drops, when it last knew */
static unsigned g_ran;          /* lead_t.ran, when it last knew */
#define LOOK_AGAIN_US (15 * 1000000LL)
#define PLAYS_GRACE_US (10 * 1000000LL) /* until a hub that came back has the playbacks again from those who wrote them */
static volatile int g_missing;  /* keys the storage did not have (compare_stored): look again soon */
static int g_newer;             /* the storage holds newer writes: start over (still_ours) */

static void *hub_watch(void *arg)
{
    unsigned news = *(unsigned *)arg;
    int up = 0;
    int64_t clock_at = mono_us() + 15 * 1000000LL, look_at = mono_us() + LOOK_AGAIN_US, plays_at = INT64_MAX;
    while (!H.stop) {
        lead_t v;
        lead_view(&v);
        int was_up = up;
        up = v.linked && v.hub;
        if (up && !was_up) {
            ask_followed();
            ask_plays(0);
            plays_at = mono_us() + PLAYS_GRACE_US;
        } else if (up && mono_us() >= plays_at) {
            ask_plays(1);
            plays_at = INT64_MAX;
        }
        /* Not while another engine still runs: what it wrote last would be the newer one. */
        int fresh = v.news != news;
        if (v.settled && up && v.leads && !v.running[0] && (fresh || g_missing || mono_us() >= look_at)) {
            if (fresh) {
                news = v.news;
                look_at = mono_us() + LOOK_AGAIN_US;
                hub_clock_sample(3, 500);
            } else if (!g_missing) {
                look_at = INT64_MAX;
            }
            g_missing = 0;
            size_t len;
            char *keys = stored_keys(&len);
            if (!keys) look_at = mono_us() + LOOK_AGAIN_US;
            if (keys || fresh) {
                ev_t *e = calloc(1, sizeof *e);
                e->type = EV_HUB;
                e->del = !fresh;
                e->payload = keys;
                e->len = len;
                push(e);
            }
        }
        if (!H.stop && mono_us() >= clock_at) {
            hub_clock_sample(1, 500);
            clock_at = mono_us() + 15 * 1000000LL;
        }
        for (int i = 0; i < 10 && !H.stop; i++) {
            g_cut = g_rivals && !lead_link_open(); /* only where another engine takes over */
            z_sleep_ms(100);
        }
    }
    return NULL;
}

static void not_stored(entry_t *e, void *arg)
{
    (void)arg;
    e->stored = 0;
}

typedef struct { int all, any, wrote, missing, newer; } compare_t;

/* A held key against the storage. One that is still not there after it was put twice was deleted later elsewhere: a storage
   says nothing of a deletion. Once is not enough: the storage may have come up in between. */
static void put_held(entry_t *e, void *arg)
{
    compare_t *c = arg;
    if (!e->doc || !e->rev) return;
    if (c->all) e->missed = 0;
    if (e->stored) {
        e->missed = 0;
    } else if (c->any) {
        if (e->missed == 2) {
            LOG("%s was deleted elsewhere", e->key);
            kv_delete_own(e->key); /* who follows the key has just seen it put again */
            c->newer++;
            return;
        }
        e->missed++;
        c->missing++;
    }
    if (!c->all && e->stored >= e->rev) return;
    kv_put_again(e);
    c->wrote++;
}

/* What this process holds against what the storage holds (stored_keys): of each key the newer write stays (docs/MESH.md
   "Newest wins"). `all`: a new hub is up, whose storage may lack anything, and is given everything when the read failed (NULL). */
static void compare_stored(char *lines, int all)
{
    compare_t c = { .all = all, .any = lines && *lines };
    int gone = 0;
    for (int i = 0; i < 2; i++) kv_each(OWN[i], not_stored, NULL);
    for (char *k = lines, *nl; k && *k; k = nl + 1) {
        if (!(nl = strchr(k, '\n'))) break;
        *nl = 0;
        char *key;
        uint64_t rev = strtoull(k, &key, 10);
        key++;
        entry_t *e = kv_find(key);
        uint64_t mine = e ? e->rev : kv_gone_rev(key);
        if (e && rev > e->stored) e->stored = rev;
        if (rev > mine) {
            if (!c.newer++) LOG("%s changed elsewhere since", key);
        } else if (!e && rev < mine) {
            kv_delete_again(key, mine);
            gone++;
        }
    }
    for (int i = 0; i < 2 && !c.newer; i++) kv_each(OWN[i], put_held, &c);
    if (c.newer) g_newer = 1;
    else if (all) LOG("a new hub is up: wrote %d key(s) again, removed %d it no longer holds", c.wrote, gone);
    g_missing = c.missing;
}

/* ── declarations ───────────────────────────────────────────────────── */
static z_owned_liveliness_token_t g_token, g_engine, g_run;
static int g_have_token, g_have_run;

/* The hub names a key that this session has declared something on by an id. zenoh-pico (1.10.2) withdraws the id with the
   subscriber or the token that it was declared for, and takes a message that still comes with it for a broken link: it
   frees the link, though this process may be sending on it just then, and connects again. So what goes while the session
   lives, a followed key and the tokens, is declared on a key that was declared here once and keeps its id. Everything
   else goes with the session, never one by one. Main thread only. */
typedef struct known { z_owned_keyexpr_t ke; struct known *next; char key[]; } known_t;

static const z_loaned_keyexpr_t *known_key(const char *key)
{
    static known_t *all;
    known_t *k = all;
    while (k && strcmp(k->key, key)) k = k->next;
    if (k) return z_loan(k->ke);
    char nk[300];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) < 0) return NULL;
    k = malloc(sizeof *k + strlen(key) + 1);
    if (z_declare_keyexpr(z_loan(H.session), &k->ke, z_loan(ke)) < 0) { free(k); return NULL; }
    strcpy(k->key, key);
    k->next = all;
    all = k;
    return z_loan(k->ke);
}

int declare_token(z_owned_liveliness_token_t *token, const char *key)
{
    const z_loaned_keyexpr_t *ke = known_key(key);
    return ke && z_liveliness_declare_token(z_loan(H.session), token, ke, NULL) == 0 ? 0 : -1;
}

int source_follow(const char *key, z_owned_subscriber_t *sub)
{
    const z_loaned_keyexpr_t *ke = known_key(key);
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, on_source, NULL, NULL);
    if (ke && z_declare_subscriber(z_loan(H.session), sub, ke, z_move(cb), NULL) == 0) return 0;
    LOG("cannot subscribe to %s", key);
    return -1;
}

static void subscribe(const char *key, void (*fn)(z_loaned_sample_t *, void *))
{
    char nk[300];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, fn, NULL, NULL);
    if (z_view_keyexpr_from_str(&ke, nk) < 0 || z_declare_background_subscriber(z_loan(H.session), z_loan(ke), z_move(cb), NULL) < 0)
        LOG("cannot subscribe to %s", nk);
}

/* The answers come as events. A stream (a key with an @ chunk) is not stored: it has a value with its next sample. */
int source_ask(const char *key)
{
    if (strstr(key, "/@")) return 0;
    char nk[300];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) < 0) return 0;
    z_get_options_t opts;
    z_get_options_default(&opts);
    opts.timeout_ms = 5000;
    opts.consolidation = z_query_consolidation_none();
    z_owned_closure_reply_t cb;
    z_closure_reply(&cb, on_sourced, on_asked, strdup(key));
    if (z_get(z_loan(H.session), z_loan(ke), "", z_move(cb), &opts) < 0) LOG("cannot read %s", nk); /* and on_asked is called */
    return 1;
}

/* the keys served, for svc/dmx/<zid>/@endpoints (a router lists no queryable on a verbatim chunk) */
#define MAX_SERVED 16
static char g_served[MAX_SERVED][96];
static int g_nserved;

int host_endpoints(char *buf, size_t cap)
{
    size_t n = 0;
    n += (size_t)snprintf(buf + n, cap - n, "[");
    for (int i = 0; i < g_nserved && n < cap; i++) {
        if (strstr(g_served[i], "/@endpoints")) continue;
        n += (size_t)snprintf(buf + n, cap - n, "%s\"%s\"", n > 1 ? "," : "", g_served[i]);
    }
    if (n < cap) n += (size_t)snprintf(buf + n, cap - n, "]");
    return n < cap ? 0 : -1;
}

static void serve(const char *key)
{
    char nk[256];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    z_owned_closure_query_t cb;
    z_closure_query(&cb, on_query, NULL, NULL);
    if (g_nserved == MAX_SERVED || z_view_keyexpr_from_str(&ke, nk) < 0 ||
        z_declare_background_queryable(z_loan(H.session), z_loan(ke), z_move(cb), NULL) < 0) {
        LOG("cannot serve %s", nk);
        return;
    }
    snprintf(g_served[g_nserved++], sizeof g_served[0], "%s", key);
}

/* ── startup replay: get [<ns>/]dmx/(everything) and held/dmx/(everything) from the storages ─────── */
typedef struct { char *key; char *raw; uint64_t rev; int rank; } rep_t;
typedef struct { rep_t *at; size_t n, cap; } reps_t;

static int cmp_rep(const void *a, const void *b)
{
    const rep_t *x = a, *y = b;
    if (x->rank != y->rank) return x->rank - y->rank;
    return strcmp(x->key, y->key);
}

static void rep_add(const char *key, uint64_t rev, const z_loaned_bytes_t *value, void *arg)
{
    reps_t *r = arg;
    if (r->n == r->cap) r->at = realloc(r->at, (r->cap = r->cap ? r->cap * 2 : 256) * sizeof *r->at);
    size_t len;
    r->at[r->n++] = (rep_t){ .key = strdup(key), .raw = bytes_str(value, &len), .rev = rev, .rank = rec_rank(key) };
}

static void reps_free(reps_t *r)
{
    for (size_t i = 0; i < r->n; i++) { free(r->at[i].key); free(r->at[i].raw); }
    free(r->at);
    memset(r, 0, sizeof *r);
}

/* The stored show goes into the model, dependencies first. */
static void replay(reps_t *r)
{
    qsort(r->at, r->n, sizeof *r->at, cmp_rep);
    for (rep_t *k = r->at; k < r->at + r->n; k++) {
        entry_t *e = kv_find(k->key);
        if (!e || k->rev > e->rev) rec_put(k->key, k->raw, k->rev);
        if (!kv_find(k->key)) kv_gone(k->key, k->rev); /* not taken: known, so not news later */
    }
    LOG("restored %zu stored key(s)", r->n);
    reps_free(r);
}

/* ── Art-Net / sACN ─────────────────────────────────────────────────── */
static artnet_node_t *g_art;
static int g_sacn_up;           /* 1 up, -1 failed */
static uint8_t g_seq[CAP_IFACES];
static int g_muted;             /* no output: another engine takes over (still_ours) */

/* One frame per enabled interface, built and sent one at a time (one 512-byte
   buffer, whatever the number of interfaces). */
static void outputs(void)
{
    dmx_show_engine_t *se = tree_engine(H.tree);
    dmx_show_t *S = tree_show(H.tree);
    uint8_t frame[512];
    for (int i = 0; se && !g_muted && i < S->n_ifaces; i++) {
        iface_t *f = &S->interfaces[i];
        if (!f->enabled) continue;
        int art = H.artnet_on && (!strcmp(f->protocol, "artnet") || !strcmp(f->protocol, "both"));
        int sacn = H.sacn_on && (!strcmp(f->protocol, "sacn") || !strcmp(f->protocol, "both"));
        if (!art && !sacn) continue;
        if (dmx_show_wire_u8(se, f->universe, frame) != 0) memset(frame, 0, sizeof frame);
        if (art) {
            if (!g_art) g_art = artnet_create();
            if (g_art) {
                uint8_t pkt[ARTNET_DMX_LEN];
                g_seq[i] = (uint8_t)(g_seq[i] % 255 + 1);
                size_t n = artnet_build_dmx(pkt, g_seq[i], f->net, f->subnet, f->art_uni, frame);
                uint32_t dst = artnet_parse_ip(f->host, artnet_parse_ip(ARTNET_BCAST_IP, 0));
                artnet_send(g_art, dst, f->dst_port ? f->dst_port : ARTNET_PORT, pkt, n);
            }
        }
        if (sacn) {
            if (!g_sacn_up) {
                z_id_t zid = z_info_zid(z_loan(H.session));   /* the source's CID: this session's id */
                g_sacn_up = sacn_output_init(zid.id) == 0 ? 1 : -1;
                if (g_sacn_up < 0) LOG("sACN output unavailable");
            }
            if (g_sacn_up > 0) {
                sacn_route_t r;
                memset(&r, 0, sizeof r);
                r.e131_uni = sacn_uni_from_artnet(f->net, f->subnet, f->art_uni);
                r.unicast = f->host[0] && strcmp(f->host, ARTNET_BCAST_IP) && strcmp(f->host, "255.255.255.255");
                if (r.unicast) snprintf(r.host, sizeof r.host, "%s", f->host);
                sacn_output_frame(&r, frame);
            }
        }
    }
    if (g_sacn_up > 0) sacn_output_end();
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
    snprintf(H.version, sizeof H.version, "0.0.0");
    H.tick_hz = 44;
    H.compile_ms = 50;
    H.artnet_on = H.sacn_on = 1;
    /* Not started by an agent (an ESP32, a test): no folder, the built-in manifest. */
    if (!ext) {
        H.ext_dir[0] = 0;
        return 0;
    }
    yyjson_doc *d = yyjson_read(ext, strlen(ext), 0);
    if (!d) { LOG("STUDIO_EXTENSION is not JSON"); return -1; }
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

/* ── scheduled requests (startAt): kept by their instant, those of one
   instant in the order they arrived, run by the main loop ── */
static ev_t *g_sched;

/* Keeps a request that runs later; 0 when it runs now. A refusal was answered: the event is done. */
static int scheduled(ev_t *e)
{
    if (e->type != EV_QUERY) return 0;
    int when = cmd_when(e->key, e->params, &e->q, &e->at);
    if (when == 0) return 0;
    if (when < 0) { z_drop(z_move(e->q)); ev_free(e); return 1; }
    e->due = mono_us() + (int64_t)((e->at - hub_now_ms()) * 1000);
    ev_t **at = &g_sched;
    while (*at && (*at)->at <= e->at) at = &(*at)->next;
    e->next = *at;
    *at = e;
    return 1;
}

/* ── the election (lead.c) ──────────────────────────────────────────── */

/* Waits until this engine is the one to run, with a hub's storages to read the show from. 0: stopped before. */
static int stand_by(void)
{
    char said[200] = "", say[200];
    while (!H.stop) {
        lead_t v;
        lead_view(&v);
        if (v.settled && v.linked) {
            if (v.leads && v.hub && !v.running[0]) {
                if (said[0]) LOG("no other engine runs: taking over");
                g_rivals = v.others;
                g_drops = v.drops;
                g_ran = v.ran;
                return 1;
            }
            if (!v.leads) snprintf(say, sizeof say, "standing by: %s leads", v.best);
            else if (v.running[0]) snprintf(say, sizeof say, "elected: waiting until %s has stopped", v.running);
            else snprintf(say, sizeof say, "elected: waiting for a hub's storages");
            if (strcmp(say, said)) LOG("%s", say);
            snprintf(said, sizeof said, "%s", say);
        }
        ev_t *e = pop_until(mono_us() + 50000);
        if (e) ev_free(e);
    }
    return 0;
}

/* Waits until this engine is the one to run and has read the stored show, all of it: on a part, it would run as if the
   rest had been deleted. 0: stopped before. */
static int take_show(lead_t *was, reps_t *show)
{
    for (int tries = 0; stand_by(); tries++) {
        lead_view(was);         /* before the keys are read: a hub that comes up meanwhile gets them again */
        if (read_stored(OWN[0], 10000, rep_add, show) && read_stored(OWN[1], 10000, rep_add, show)) return 1;
        reps_free(show);
        if (!tries) LOG("cannot read the stored show: reading it again until all of it has come");
        for (int i = 0; i < 10 && !H.stop; i++) z_sleep_ms(100);
    }
    return 0;
}

/* Whether this engine goes on running. */
static int still_ours(void)
{
    lead_t v;
    lead_view(&v);
    if (v.linked && !v.leads) {             /* a better token is there: no need to wait until the others settle */
        LOG("%s leads: stepping down", v.best);
        return 0;
    }
    if ((g_rivals || v.ran != g_ran) && v.linked && v.hub && v.drops != g_drops) {
        /* Another engine has run meanwhile, one that stood by or one that came up later (it still ran when the link came
           back): what this one holds may be older than what that one wrote. */
        LOG("the hub is back: starting over from the show as it is now");
        return 0;
    }
    if (g_newer) {
        LOG("the storage holds newer writes: starting over with them");
        return 0;
    }
    int muted = g_rivals && (!v.linked || g_cut);
    if (muted && !g_muted) LOG("the hub is gone and another engine stands by: no output from here on");
    if (!muted && g_muted) LOG("the hub is there: output again");
    g_muted = muted;
    if (v.settled && v.linked && v.hub && !g_cut) { /* without a hub's storages the check above still has to come */
        g_rivals = v.others;
        g_drops = v.drops;
        g_ran = v.ran;
    }
    return 1;
}

/* ── main ───────────────────────────────────────────────────────────── */
/* dmx/effect/<id>/@follow/<field>[/<group>/<channel type>] has a new value: the engine shows it from the next frame
   on. Nothing is compiled, stored or answered. */
static void follow(const char *key, const char *payload, int del)
{
    unsigned id, group = 0, type = 0;
    char field[24], *end = "";
    int n = 0, got = sscanf(key, "dmx/effect/%u/@follow/%23[^/]%n/%u/%u%n", &id, field, &n, &group, &type, &n);
    if ((got != 2 && got != 4) || key[n]) return;
    float v = del || !strcmp(payload, "null") ? NAN : !strcmp(payload, "true") ? 1.0f : !strcmp(payload, "false") ? 0.0f : strtof(payload, &end);
    if (end == payload || *end) return;                      /* not a number */
    if (dmx_show_effect_follow(tree_show(H.tree), id, field, group, type, v) > 0) dmx_show_apply_effect(tree_engine(H.tree), id);
}

static void handle(ev_t *e)
{
    switch (e->type) {
    case EV_QF: {
        /* one MTC quarter-frame byte (a JSON number) */
        char *end;
        double b = strtod(e->payload, &end);
        if (end != e->payload) {
            if (b >= 0 && b <= 255) tree_tc_qf(H.tree, (uint8_t)b);
            else LOG("qf: one MTC data byte (0..255)");
        }
        break;
    }
    case EV_FRAME:
        dmx_show_effect_frame(tree_engine(H.tree), (dmx_id_t)strtoul(e->key + strlen("dmx/effect/"), NULL, 10), (const uint8_t *)e->payload, (uint32_t)e->len);
        break;
    case EV_FOLLOW: follow(e->key, e->payload, e->del); break;
    case EV_PLAY: holds_playback(e->key, e->del ? NULL : e->payload, e->rev); break;
    case EV_PLAYS: holds_playbacks(e->payload, e->len, e->del, e->due); break;
    case EV_SOURCE: holds_source(e->key, e->del ? NULL : e->payload, e->rev); break;
    case EV_SOURCED: holds_sourced(e->key); break;
    case EV_QUERY:
        cmd_handle(e->key, e->params ? e->params : "", e->payload, e->len, &e->q);
        z_drop(z_move(e->q));
        break;
    case EV_HUB: compare_stored(e->payload, !e->del); break;
    default: break;
    }
}

/* Answers what is still queued, so no caller waits for a timeout. */
static void drain(void)
{
    while (g_sched) {
        ev_t *s = g_sched;
        g_sched = s->next;
        z_drop(z_move(s->q));
        ev_free(s);
    }
    for (ev_t *e; (e = pop_until(0));) {
        if (e->type == EV_QUERY) z_drop(z_move(e->q));
        ev_free(e);
    }
}

/* A file of the extension folder: malloc'd and NUL-terminated, or NULL. */
static char *ext_file(const char *rel, size_t *len)
{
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

int main(void)
{
    setvbuf(stderr, NULL, _IOLBF, 0);
#if defined(__unix__) || defined(__APPLE__)
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
#endif
    z_mutex_init(&g_mu);
    z_condvar_init(&g_cv);
    kv_init();
    if (read_env() < 0) return 2;
    char err[300];
    {
        /* the folder's manifest when an agent gave one, else the one this build carries */
        size_t mlen = 0;
        char *mjson = H.ext_dir[0] ? ext_file("manifest.json", &mlen) : NULL;
        int rc = mjson ? schema_load("manifest.json", mjson, mlen, err, sizeof err)
                       : schema_load("the built-in manifest", BUILTIN_MANIFEST, strlen(BUILTIN_MANIFEST), err, sizeof err);
        free(mjson);
        if (rc < 0) { LOG("%s", err); return 2; }
    }
    if (!H.ext_dir[0]) {
        yyjson_doc *info = yyjson_read(BUILTIN_MANIFEST, strlen(BUILTIN_MANIFEST), 0);
        snprintf(H.version, sizeof H.version, "%s", jstr(info ? yyjson_doc_get_root(info) : NULL, "version", "0.0.0"));
        if (info) yyjson_doc_free(info);
        LOG("no STUDIO_EXTENSION: running on the built-in manifest (%s)", H.version);
    }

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

    /* The agent that started this process finds it by run/<agent>/dmx/<pid>
       and adopts it after a restart instead of starting another. Started by
       hand (no STUDIO_NAME), it belongs to no agent. */
    const char *agent = getenv("STUDIO_NAME");
    if (agent && *agent) {
        char rk[160];
        snprintf(rk, sizeof rk, "run/%s/dmx/%ld", agent, HOST_PID());
        g_have_run = declare_token(&g_run, rk) == 0;
    }

    subscribe("ext/dmx/@shutdown", on_shutdown);
    if (lead_start(&g_engine) < 0) { LOG("cannot take part in the election"); return 1; }
    lead_t was;
    reps_t show = { 0 };
    if (!take_show(&was, &show)) {
        z_liveliness_undeclare_token(z_move(g_engine));
        if (g_have_run) z_liveliness_undeclare_token(z_move(g_run));
        z_drop(z_move(H.session));
        return 0;
    }

    H.tree = tree_create();
    tree_set_compile_policy(H.tree, H.compile_ms >= 0 ? H.compile_ms : 50);
    tree_set_callbacks(H.tree, rec_on_current, rec_on_compiled, NULL);
    hub_clock_sample(5, 2000);

    /* the stored keys, once: nobody else writes them (set requests come
       through the set/dmx/ queryable, served below) */
    replay(&show);
    tree_compile(H.tree);
    H.ready = 1;
    holds_restore();
    subscribe("playback/**", on_play);
    ask_plays(0);

    subscribe("dmx/timecode/@qf", on_qf);
    subscribe("dmx/effect/*/@rgb", on_frame);
    subscribe(FOLLOWED, on_follow);
    static const char *cmds[] = { "go", "back", "off", "release", "blackout" };
    for (size_t i = 0; i < sizeof cmds / sizeof *cmds; i++) {
        char k[64];
        snprintf(k, sizeof k, "dmx/@command/%s", cmds[i]);
        serve(k);
    }
    serve("dmx/@program");
    serve("set/dmx/**");
    serve("set/held/dmx/**");

    z_owned_task_t hub_th;
    z_task_init(&hub_th, NULL, hub_watch, &was.news);

    /* The service token svc/dmx/<session zid>: a name for this session's queryables (which it lists at
       svc/dmx/<zid>/@endpoints) and the ready signal the hub waits for, so it is declared once everything is
       served. */
    char tok[64], eps[96];
    snprintf(tok, sizeof tok, "svc/dmx/%s", H.svc_id);
    snprintf(eps, sizeof eps, "%s/@endpoints", tok);
    serve(eps);
    g_have_token = declare_token(&g_token, tok) == 0;
    LOG("dmx-host %s up (%s, tick %.0f Hz)", H.version, url, H.tick_hz);

    int64_t period = (int64_t)(1e6 / H.tick_hz);
    int64_t next = mono_us(), last = next, look = next;
    int stepped_down = 0;
    while (!H.stop) {
        if (mono_us() >= look) {
            if (!still_ours()) { stepped_down = 1; H.stop = 1; break; }
            look = mono_us() + 100000;
        }
        ev_t *e = pop_until(g_sched && g_sched->due < next ? g_sched->due : next);
        if (e) {
            if (!scheduled(e)) { handle(e); ev_free(e); }
            continue;
        }
        if (H.stop) break;
        int64_t now = mono_us();
        while (g_sched && g_sched->due <= now) {
            ev_t *s = g_sched;
            g_sched = s->next;
            s->next = NULL;
            handle(s);
            ev_free(s);
        }
        if (now < next) continue;
        holds_frame();
        tree_frame(H.tree, (uint64_t)(now - last), now);
        last = now;
        rec_frame();
        outputs();
        next += period;
        if (next < now) next = now + period;       /* fell behind: do not burst */
    }

    LOG("stopping");
    drain();
    /* The next engine waits for these tokens to go: before the join, which may wait for a request that is under way. */
    if (g_have_token) z_liveliness_undeclare_token(z_move(g_token));
    z_liveliness_undeclare_token(z_move(g_engine));
    z_task_join(z_move(hub_th)); /* its requests use the session, which is dropped below with all that was declared on it */
    if (g_have_run) z_liveliness_undeclare_token(z_move(g_run));
    if (g_art) artnet_destroy(g_art);
    drain();
    /* The end of an sACN stream tells its receivers to let go of the light: not when another engine carries it on. */
    if (g_sacn_up > 0 && !stepped_down && !g_rivals) sacn_output_deinit();
    z_drop(z_move(H.session));
    tree_destroy(H.tree);
    z_condvar_drop(z_move(g_cv));
    z_mutex_drop(z_move(g_mu));
    return stepped_down ? 3 : 0;    /* an exit its agent did not ask for: it starts this engine again */
}
