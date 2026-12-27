/* lead.c — which engine of the show runs (docs/MESH.md "Controller leadership"): the election of the Node
 * controllers (sdk/node/host.js), among dmx-hosts.
 *
 * Every dmx-host holds lead/dmx/<rank>/<zid> (STUDIO_RANK, its agent's rank); the lowest rank, then the lowest zid,
 * leads. The one that runs also holds svc/dmx/<zid>, from when it serves until its last frame is out: an engine that
 * is elected waits until no other one holds it, so two never send the same universes.
 *
 * The tokens are followed with liveliness subscribers, never asked for with a liveliness get: a router numbers the
 * tokens it sends to a subscriber, but gives all those of a get the id 0, and zenoh-pico (1.10.2) closes the session
 * when an id it knows comes back with another key.
 *
 * zenoh-pico reports every token as gone when the link to the hub is lost, this engine's own ones too. The router
 * sends a session its own tokens back, so the own lead token says whether what is known here counts. */
#include "host.h"

#include <stdlib.h>
#include <string.h>

#define SETTLE_US 300000        /* tokens come and go one by one: a view counts once nothing has changed for this long */

typedef struct tok { char *key; struct tok *next; } tok_t;
static z_owned_mutex_t g_mu;    /* the tokens: Zenoh's thread writes them, the main thread and hub_watch read them */
static tok_t *g_toks;
static int64_t g_changed;
static unsigned g_news, g_drops, g_ran;
static char g_me[96], g_my_svc[64];

static int is(const char *key, const char *prefix) { return !strncmp(key, prefix, strlen(prefix)); }

static void on_token(z_loaned_sample_t *s, void *arg)
{
    (void)arg;
    z_view_string_t v;
    z_keyexpr_as_view_string(z_sample_keyexpr(s), &v);
    size_t n = z_string_len(z_loan(v));
    char *full = malloc(n + 1);
    memcpy(full, z_string_data(z_loan(v)), n);
    full[n] = 0;
    const char *key = local_key(full);
    int up = z_sample_kind(s) != Z_SAMPLE_KIND_DELETE;

    z_mutex_lock(z_loan_mut(g_mu));
    tok_t **at = &g_toks;
    while (*at && strcmp((*at)->key, key)) at = &(*at)->next;
    if (up != (*at != NULL)) {
        if (up) {
            tok_t *t = calloc(1, sizeof *t);
            t->key = strdup(key);
            *at = t;
        } else {
            tok_t *t = *at;
            *at = t->next;
            free(t->key);
            free(t);
        }
        g_changed = mono_us();
        if (!up && !strcmp(key, g_me)) g_drops++;
        if (up && is(key, "svc/dmx/") && strcmp(key, g_my_svc)) g_ran++;
        /* a storage that may lack what this engine wrote, or one that another engine wrote to */
        if (up ? is(key, "svc/studio-agent/") : is(key, "svc/dmx/") && strcmp(key, g_my_svc)) g_news++;
    }
    z_mutex_unlock(z_loan_mut(g_mu));
    free(full);
}

static int follow_tokens(const char *key)
{
    char nk[160];
    ns_key(nk, sizeof nk, key);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) < 0) return -1;
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, on_token, NULL, NULL);
    z_liveliness_subscriber_options_t opts;
    z_liveliness_subscriber_options_default(&opts);
    opts.history = true;
    if (z_liveliness_declare_background_subscriber(z_loan(H.session), z_loan(ke), z_move(cb), &opts) == 0) return 0;
    LOG("cannot follow %s", nk);
    return -1;
}

int lead_start(z_owned_liveliness_token_t *token)
{
    const char *rv = getenv("STUDIO_RANK");
    unsigned long rank = rv && *rv && strspn(rv, "0123456789") == strlen(rv) ? strtoul(rv, NULL, 10) : 100;
    z_mutex_init(&g_mu);
    snprintf(g_me, sizeof g_me, "lead/dmx/%lu/%s", rank, H.svc_id);
    snprintf(g_my_svc, sizeof g_my_svc, "svc/dmx/%s", H.svc_id);
    g_changed = mono_us();
    /* the own token last: when it comes back, the router has sent the ones it knew */
    if (follow_tokens("svc/studio-agent/*") < 0 || follow_tokens("svc/dmx/*") < 0 || follow_tokens("lead/dmx/*/*") < 0) return -1;
    char nk[160];
    ns_key(nk, sizeof nk, g_me);
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, nk) < 0) return -1;
    return z_liveliness_declare_token(z_loan(H.session), token, z_loan(ke), NULL) == 0 ? 0 : -1;
}

/* A lead token's rank and zid; 0 for another shape. */
static int parse(const char *key, unsigned long *rank, const char **zid)
{
    char *end;
    if (!is(key, "lead/dmx/") || key[9] < '0' || key[9] > '9') return 0;
    *rank = strtoul(key + 9, &end, 10);
    *zid = end + 1;
    return *end == '/' && end[1];
}

void lead_view(lead_t *v)
{
    memset(v, 0, sizeof *v);
    unsigned long best = 0;
    const char *best_zid = NULL, *best_key = NULL;
    z_mutex_lock(z_loan_mut(g_mu));
    for (tok_t *t = g_toks; t; t = t->next) {
        unsigned long rank;
        const char *zid;
        if (is(t->key, "svc/studio-agent/")) v->hub = 1;
        else if (is(t->key, "svc/dmx/")) {
            if (strcmp(t->key, g_my_svc)) snprintf(v->running, sizeof v->running, "%s", t->key);
        } else if (parse(t->key, &rank, &zid)) {
            if (!strcmp(t->key, g_me)) v->linked = 1;
            else v->others++;
            if (!best_key || rank < best || (rank == best && strcmp(zid, best_zid) < 0)) {
                best = rank;
                best_zid = zid;
                best_key = t->key;
            }
        }
    }
    if (best_key) snprintf(v->best, sizeof v->best, "%s", best_key);
    v->leads = v->linked && !strcmp(v->best, g_me);
    v->settled = mono_us() - g_changed >= SETTLE_US;
    v->news = g_news;
    v->drops = g_drops;
    v->ran = g_ran;
    z_mutex_unlock(z_loan_mut(g_mu));
}

/* zenoh-pico takes a link the hub has closed for one with nothing to read, until its lease is over. Sending on it fails
 * at once, so this sends an empty message that nobody takes and no storage keeps (an `@` key). */
int lead_link_open(void)
{
    char nk[160];
    ns_key(nk, sizeof nk, "dmx/@link");
    z_view_keyexpr_t ke;
    z_view_keyexpr_from_str(&ke, nk);
    z_owned_bytes_t nothing;
    z_bytes_empty(&nothing);
    return z_put(z_loan(H.session), z_loan(ke), z_move(nothing), NULL) == 0;
}
